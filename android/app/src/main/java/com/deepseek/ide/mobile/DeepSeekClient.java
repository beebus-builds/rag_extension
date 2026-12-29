package com.deepseek.ide.mobile;

import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Calls an AI provider's chat API from a background thread and forwards SSE
 * deltas to the WebView via window.__nativeChatEvent(event).
 *
 * Supported provider modes (same presets as the desktop app):
 *   - "openai"    -> POST {baseUrl}/chat/completions (OpenAI-compatible SSE;
 *                    DeepSeek, OpenAI, Gemini, Qwen, Groq, Mistral, NVIDIA,
 *                    OpenRouter, Together, Meta, custom servers...)
 *   - "anthropic" -> POST {baseUrl}/messages (Anthropic Messages streaming SSE)
 */
final class DeepSeekClient {
    static final String DEFAULT_BASE_URL = "https://api.deepseek.com";
    static final String DEFAULT_MODEL = "deepseek-flash";
    private static final String ANTHROPIC_VERSION = "2023-06-01";

    private static final String SYSTEM_PROMPT =
            "You are an AI coding assistant working inside a local IDE. "
            + "Follow the [DeepSeek IDE instructions] in the user's message exactly whenever you propose file changes. "
            + "When you are only answering a question, do not emit edit blocks.";

    private final WebView webView;
    private volatile HttpURLConnection activeConn;
    private volatile Thread thread;
    private final AtomicBoolean cancelled = new AtomicBoolean(false);

    DeepSeekClient(WebView webView) {
        this.webView = webView;
    }

    void send(int requestId, JSONObject cfg, JSONArray history) {
        cancel();
        cancelled.set(false);
        Thread t = new Thread(() -> run(requestId, cfg, history), "deepseek-chat");
        t.setDaemon(true);
        thread = t;
        t.start();
    }

    void cancel() {
        cancelled.set(true);
        HttpURLConnection c = activeConn;
        if (c != null) {
            try { c.disconnect(); } catch (Exception ignored) { }
        }
        Thread t = thread;
        if (t != null) t.interrupt();
    }

    /* ------------------------------ shared config ------------------------------ */

    private static String cfgStr(JSONObject cfg, String key, String def) {
        if (cfg == null) return def;
        String v = cfg.optString(key, def);
        if (v == null) return def;
        return v.trim();
    }

    private void run(int requestId, JSONObject cfg, JSONArray history) {
        String mode = cfgStr(cfg, "mode", "openai");
        String name = cfgStr(cfg, "name", "The provider");
        if (name.isEmpty()) name = "The provider";
        String apiKey = cfgStr(cfg, "apiKey", "");
        String baseUrl = cfgStr(cfg, "baseUrl", "");
        String model = cfgStr(cfg, "model", "");
        boolean thinking = cfg != null && cfg.optBoolean("thinking", false);
        boolean requiresKey = cfg == null || cfg.optBoolean("requiresKey", true);

        if (requiresKey && apiKey.isEmpty()) {
            emitError(requestId, "NO_API_KEY", "Add your " + name + " API key in Settings first.");
            return;
        }
        if (baseUrl.isEmpty()) {
            emitError(requestId, "NO_BASE_URL", "Enter the " + name + " base URL in Settings first.");
            return;
        }
        if (model.isEmpty()) {
            emitError(requestId, "NO_MODEL", "Choose a model for " + name + " in Settings first.");
            return;
        }
        if ("anthropic".equals(mode)) {
            runAnthropic(requestId, cfg, history, name, apiKey, baseUrl, model, thinking);
        } else {
            runOpenAI(requestId, cfg, history, name, apiKey, baseUrl, model, thinking);
        }
    }

    /* --------------------------- OpenAI-compatible API --------------------------- */

    private void runOpenAI(int requestId, JSONObject cfg, JSONArray history, String name,
                           String apiKey, String baseUrl, String model, boolean thinking) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(chatUrl(baseUrl));
            conn = (HttpURLConnection) url.openConnection();
            activeConn = conn;
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(20000);
            conn.setReadTimeout(300000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setRequestProperty("Accept", "text/event-stream");
            if (!apiKey.isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + apiKey);
            conn.setRequestProperty("User-Agent", "DeepSeekIDE-Mobile/0.2.2");

            JSONObject body = new JSONObject();
            body.put("model", model);
            JSONArray messages = new JSONArray();
            messages.put(new JSONObject().put("role", "system").put("content", SYSTEM_PROMPT));
            for (int i = 0; i < history.length(); i++) {
                JSONObject m = history.optJSONObject(i);
                if (m == null) continue;
                String role = m.optString("role", "user");
                if (!role.equals("user") && !role.equals("assistant")) role = "user";
                messages.put(new JSONObject().put("role", role).put("content", m.optString("content", "")));
            }
            body.put("messages", messages);
            body.put("stream", true);
            // DeepSeek's API accepts the thinking flag; most other compatible servers don't.
            if (thinking && "deepseek-api".equals(cfgStr(cfg, "providerId", ""))) {
                body.put("thinking", new JSONObject().put("type", "enabled"));
            }

            byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(payload);
                os.flush();
            }

            int code = conn.getResponseCode();
            String contentType = conn.getContentType();
            InputStream is = code >= 200 && code < 300 ? conn.getInputStream() : conn.getErrorStream();
            if (is == null) is = new ByteArrayInputStream(new byte[0]);

            if (code < 200 || code >= 300) {
                String raw = readAll(is);
                String apiMsg = parseApiError(raw);
                emitError(requestId, errCodeFor(code), friendlyHttpError(code, apiMsg, name));
                return;
            }

            if (contentType != null && contentType.toLowerCase(Locale.US).contains("application/json")) {
                String raw = readAll(is);
                JSONObject obj = new JSONObject(raw);
                if (obj.has("error") && !obj.isNull("error")) {
                    emitError(requestId, "API_ERROR", name + " error: " + parseApiError(raw));
                    return;
                }
                String content = extractNonStreamContent(obj);
                String reasoning = extractNonStreamReasoning(obj);
                if (content == null || content.isEmpty()) content = reasoning == null ? "" : reasoning;
                emitDone(requestId, content, optStr(obj, "stop_reason"), obj.optJSONObject("usage"), reasoning);
                return;
            }

            StringBuilder full = new StringBuilder();
            StringBuilder reasoning = new StringBuilder();
            long lastEmit = 0;
            long lastReasoningEmit = 0;
            boolean thinkingNotified = false;
            String finishReason = null;
            JSONObject lastUsage = null;

            try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8), 8192)) {
                String line;
                while ((line = br.readLine()) != null) {
                    if (cancelled.get()) break;
                    String trimmed = line.trim();
                    if (!trimmed.startsWith("data:")) continue;
                    String data = trimmed.substring(5).trim();
                    if (data.isEmpty()) continue;
                    if (data.equals("[DONE]")) break;
                    JSONObject obj;
                    try {
                        obj = new JSONObject(data);
                    } catch (Exception e) {
                        continue;
                    }
                    if (obj.has("error") && !obj.isNull("error")) {
                        emitError(requestId, "API_ERROR", name + " error: " + parseApiError(data));
                        return;
                    }
                    JSONObject usage = obj.optJSONObject("usage");
                    if (usage != null) lastUsage = usage;
                    JSONArray choices = obj.optJSONArray("choices");
                    if (choices == null || choices.length() == 0) continue;
                    JSONObject choice = choices.optJSONObject(0);
                    if (choice == null) continue;
                    String fr = optStr(choice, "finish_reason");
                    if (fr != null && !fr.isEmpty()) finishReason = fr;
                    JSONObject delta = choice.optJSONObject("delta");
                    if (delta == null) continue;

                    String rc = optStr(delta, "reasoning_content");
                    if (rc == null) rc = optStr(delta, "reasoning");
                    if (rc != null && !rc.isEmpty()) {
                        reasoning.append(rc);
                        if (!thinkingNotified) {
                            thinkingNotified = true;
                            emitType(requestId, "thinking");
                        }
                        long now = System.currentTimeMillis();
                        if (now - lastReasoningEmit > 70) {
                            lastReasoningEmit = now;
                            emitReasoning(requestId, reasoning.toString());
                        }
                    }
                    String c = optStr(delta, "content");
                    if (c != null && !c.isEmpty()) {
                        full.append(c);
                        long now = System.currentTimeMillis();
                        if (now - lastEmit > 70) {
                            lastEmit = now;
                            emitDelta(requestId, full.toString());
                        }
                    }
                }
            }

            if (cancelled.get()) {
                emitError(requestId, "CANCELLED", "Stopped.");
                return;
            }
            String reply = full.length() > 0 ? full.toString() : reasoning.toString();
            emitDone(requestId, reply, finishReason, lastUsage, reasoning.toString());
        } catch (SocketTimeoutException e) {
            if (cancelled.get()) emitError(requestId, "CANCELLED", "Stopped.");
            else emitError(requestId, "TIMEOUT", name + " took too long to respond. Check your connection and try again.");
        } catch (IOException e) {
            if (cancelled.get()) {
                emitError(requestId, "CANCELLED", "Stopped.");
            } else {
                String detail = e.getMessage() == null ? "" : " (" + e.getMessage() + ")";
                emitError(requestId, "NETWORK",
                        "Could not reach " + name + " at " + hostOf(baseUrl) + detail + ". Check your internet connection and the Base URL in Settings.");
            }
        } catch (Exception e) {
            String m = e.getMessage();
            emitError(requestId, "ERROR", m == null || m.trim().isEmpty() ? e.toString() : m);
        } finally {
            if (activeConn == conn) activeConn = null;
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) { }
            }
        }
    }

    /* ------------------------------ Anthropic API ------------------------------ */

    private void runAnthropic(int requestId, JSONObject cfg, JSONArray history, String name,
                              String apiKey, String baseUrl, String model, boolean thinking) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(anthropicMessagesUrl(baseUrl));
            conn = (HttpURLConnection) url.openConnection();
            activeConn = conn;
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(20000);
            conn.setReadTimeout(300000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setRequestProperty("Accept", "text/event-stream");
            conn.setRequestProperty("x-api-key", apiKey);
            conn.setRequestProperty("anthropic-version", ANTHROPIC_VERSION);
            conn.setRequestProperty("User-Agent", "DeepSeekIDE-Mobile/0.2.2");

            JSONObject body = new JSONObject();
            body.put("model", model);
            body.put("max_tokens", thinking ? 12288 : 8192);
            body.put("stream", true);
            body.put("system", SYSTEM_PROMPT);
            body.put("messages", anthropicTurns(history));
            if (thinking) {
                body.put("thinking", new JSONObject().put("type", "enabled").put("budget_tokens", 2048));
            }

            byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(payload);
                os.flush();
            }

            int code = conn.getResponseCode();
            String contentType = conn.getContentType();
            InputStream is = code >= 200 && code < 300 ? conn.getInputStream() : conn.getErrorStream();
            if (is == null) is = new ByteArrayInputStream(new byte[0]);

            if (code < 200 || code >= 300) {
                String raw = readAll(is);
                String apiMsg = parseApiError(raw);
                emitError(requestId, errCodeFor(code), friendlyHttpError(code, apiMsg, name));
                return;
            }

            if (contentType != null && contentType.toLowerCase(Locale.US).contains("application/json")) {
                String raw = readAll(is);
                JSONObject obj = new JSONObject(raw);
                if (obj.has("error") && !obj.isNull("error")) {
                    emitError(requestId, "API_ERROR", name + " error: " + parseApiError(raw));
                    return;
                }
                StringBuilder full = new StringBuilder();
                StringBuilder reasoning = new StringBuilder();
                JSONArray content = obj.optJSONArray("content");
                if (content != null) {
                    for (int i = 0; i < content.length(); i++) {
                        JSONObject block = content.optJSONObject(i);
                        if (block == null) continue;
                        String type = optStr(block, "type");
                        if ("text".equals(type)) {
                            String t = optStr(block, "text");
                            if (t != null) full.append(t);
                        } else if ("thinking".equals(type)) {
                            String t = optStr(block, "thinking");
                            if (t != null) reasoning.append(t);
                        }
                    }
                }
                String reply = full.length() > 0 ? full.toString() : reasoning.toString();
                emitDone(requestId, reply, optStr(obj, "stop_reason"), obj.optJSONObject("usage"), reasoning.toString());
                return;
            }

            StringBuilder full = new StringBuilder();
            StringBuilder reasoning = new StringBuilder();
            long lastEmit = 0;
            long lastReasoningEmit = 0;
            boolean thinkingNotified = false;
            String finishReason = null;
            JSONObject lastUsage = null;

            try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8), 8192)) {
                String line;
                while ((line = br.readLine()) != null) {
                    if (cancelled.get()) break;
                    String trimmed = line.trim();
                    if (!trimmed.startsWith("data:")) continue;
                    String data = trimmed.substring(5).trim();
                    if (data.isEmpty()) continue;
                    if (data.equals("[DONE]")) break;
                    JSONObject obj;
                    try {
                        obj = new JSONObject(data);
                    } catch (Exception e) {
                        continue;
                    }
                    String type = optStr(obj, "type");
                    if ("error".equals(type) || (obj.has("error") && !obj.isNull("error"))) {
                        emitError(requestId, "API_ERROR", name + " error: " + parseApiError(data));
                        return;
                    }
                    if ("content_block_start".equals(type)) {
                        JSONObject block = obj.optJSONObject("content_block");
                        if (block != null) {
                            String bt = optStr(block, "type");
                            if ("text".equals(bt)) {
                                String t = optStr(block, "text");
                                if (t != null && !t.isEmpty()) {
                                    full.append(t);
                                    long now = System.currentTimeMillis();
                                    if (now - lastEmit > 70) { lastEmit = now; emitDelta(requestId, full.toString()); }
                                }
                            } else if ("thinking".equals(bt)) {
                                String t = optStr(block, "thinking");
                                if (t != null && !t.isEmpty()) {
                                    reasoning.append(t);
                                    if (!thinkingNotified) { thinkingNotified = true; emitType(requestId, "thinking"); }
                                    long now = System.currentTimeMillis();
                                    if (now - lastReasoningEmit > 70) { lastReasoningEmit = now; emitReasoning(requestId, reasoning.toString()); }
                                }
                            }
                        }
                    } else if ("content_block_delta".equals(type)) {
                        JSONObject d = obj.optJSONObject("delta");
                        if (d == null) continue;
                        String dt = optStr(d, "type");
                        String t = optStr(d, "text");
                        if (t != null && !t.isEmpty()) {
                            full.append(t);
                            long now = System.currentTimeMillis();
                            if (now - lastEmit > 70) { lastEmit = now; emitDelta(requestId, full.toString()); }
                        } else {
                            String th = optStr(d, "thinking");
                            if (th != null && !th.isEmpty()) {
                                reasoning.append(th);
                                if (!thinkingNotified) { thinkingNotified = true; emitType(requestId, "thinking"); }
                                long now = System.currentTimeMillis();
                                if (now - lastReasoningEmit > 70) { lastReasoningEmit = now; emitReasoning(requestId, reasoning.toString()); }
                            }
                        }
                    } else if ("message_delta".equals(type)) {
                        JSONObject d = obj.optJSONObject("delta");
                        if (d != null) {
                            String sr = optStr(d, "stop_reason");
                            if (sr != null && !sr.isEmpty()) finishReason = sr;
                        }
                        JSONObject usage = obj.optJSONObject("usage");
                        if (usage != null) lastUsage = usage;
                    } else if ("message_stop".equals(type)) {
                        break;
                    }
                }
            }

            if (cancelled.get()) {
                emitError(requestId, "CANCELLED", "Stopped.");
                return;
            }
            String reply = full.length() > 0 ? full.toString() : reasoning.toString();
            emitDone(requestId, reply, finishReason, lastUsage, reasoning.toString());
        } catch (SocketTimeoutException e) {
            if (cancelled.get()) emitError(requestId, "CANCELLED", "Stopped.");
            else emitError(requestId, "TIMEOUT", name + " took too long to respond. Check your connection and try again.");
        } catch (IOException e) {
            if (cancelled.get()) {
                emitError(requestId, "CANCELLED", "Stopped.");
            } else {
                String detail = e.getMessage() == null ? "" : " (" + e.getMessage() + ")";
                emitError(requestId, "NETWORK",
                        "Could not reach " + name + " at " + hostOf(baseUrl) + detail + ". Check your internet connection and the Base URL in Settings.");
            }
        } catch (Exception e) {
            String m = e.getMessage();
            emitError(requestId, "ERROR", m == null || m.trim().isEmpty() ? e.toString() : m);
        } finally {
            if (activeConn == conn) activeConn = null;
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) { }
            }
        }
    }

    private static JSONArray anthropicTurns(JSONArray history) throws Exception {
        JSONArray turns = new JSONArray();
        for (int i = 0; i < history.length(); i++) {
            JSONObject m = history.optJSONObject(i);
            if (m == null) continue;
            String role = "assistant".equals(m.optString("role", "user")) ? "assistant" : "user";
            String content = m.optString("content", "");
            if (content == null || content.isEmpty()) continue;
            JSONObject last = turns.length() > 0 ? turns.optJSONObject(turns.length() - 1) : null;
            if (last != null && role.equals(last.optString("role"))) {
                last.put("content", last.optString("content", "") + "\n\n" + content);
            } else {
                turns.put(new JSONObject().put("role", role).put("content", content));
            }
        }
        if (turns.length() == 0 || !"user".equals(turns.optJSONObject(0).optString("role"))) {
            JSONArray fixed = new JSONArray();
            fixed.put(new JSONObject().put("role", "user").put("content", "(continue)"));
            for (int i = 0; i < turns.length(); i++) fixed.put(turns.optJSONObject(i));
            return fixed;
        }
        return turns;
    }

    /* ------------------------------ events ------------------------------ */

    private void emitType(int requestId, String type) {
        try {
            emit(new JSONObject().put("type", type).put("requestId", requestId));
        } catch (Exception ignored) { }
    }

    private void emitDelta(int requestId, String text) {
        try {
            emit(new JSONObject().put("type", "delta").put("requestId", requestId).put("text", text));
        } catch (Exception ignored) { }
    }

    private void emitReasoning(int requestId, String text) {
        try {
            emit(new JSONObject().put("type", "reasoning").put("requestId", requestId).put("text", text));
        } catch (Exception ignored) { }
    }

    private void emitDone(int requestId, String reply, String finishReason, JSONObject usage, String reasoning) {
        try {
            JSONObject ev = new JSONObject();
            ev.put("type", "done");
            ev.put("requestId", requestId);
            ev.put("reply", reply == null ? "" : reply);
            ev.put("reasoning", reasoning == null ? "" : reasoning);
            ev.put("finishReason", finishReason == null ? JSONObject.NULL : finishReason);
            if (usage != null) ev.put("usage", usage);
            emit(ev);
        } catch (Exception ignored) { }
    }

    private void emitError(int requestId, String code, String message) {
        try {
            emit(new JSONObject().put("type", "error").put("requestId", requestId).put("code", code).put("message", message));
        } catch (Exception ignored) { }
    }

    private void emit(JSONObject event) {
        final String js = "window.__nativeChatEvent && window.__nativeChatEvent(" + safeJs(event.toString()) + ");";
        webView.post(() -> {
            try { webView.evaluateJavascript(js, null); } catch (Exception ignored) { }
        });
    }

    private static String safeJs(String json) {
        return json.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029");
    }

    /* ------------------------------ response helpers ------------------------------ */

    private static String extractNonStreamContent(JSONObject obj) {
        JSONArray choices = obj.optJSONArray("choices");
        if (choices == null || choices.length() == 0) return null;
        JSONObject choice = choices.optJSONObject(0);
        if (choice == null) return null;
        JSONObject msg = choice.optJSONObject("message");
        if (msg == null) return null;
        return optStr(msg, "content");
    }

    private static String extractNonStreamReasoning(JSONObject obj) {
        JSONArray choices = obj.optJSONArray("choices");
        if (choices == null || choices.length() == 0) return null;
        JSONObject choice = choices.optJSONObject(0);
        if (choice == null) return null;
        JSONObject msg = choice.optJSONObject("message");
        if (msg == null) return null;
        String r = optStr(msg, "reasoning_content");
        if (r == null) r = optStr(msg, "reasoning");
        return r;
    }

    private static String optStr(JSONObject o, String key) {
        if (o == null || !o.has(key) || o.isNull(key)) return null;
        return o.optString(key, null);
    }

    private static String parseApiError(String raw) {
        if (raw == null) return "";
        try {
            JSONObject obj = new JSONObject(raw);
            Object err = obj.opt("error");
            if (err instanceof JSONObject) {
                String m = optStr((JSONObject) err, "message");
                if (m != null && !m.isEmpty()) return m;
            } else if (err instanceof String && !((String) err).isEmpty()) {
                return (String) err;
            }
            String m = optStr(obj, "message");
            if (m != null && !m.isEmpty()) return m;
        } catch (Exception ignored) { }
        String t = raw.trim();
        return t.length() > 300 ? t.substring(0, 300) + "…" : t;
    }

    private static String errCodeFor(int code) {
        if (code == 401 || code == 403) return "BAD_KEY";
        if (code == 402) return "NO_BALANCE";
        if (code == 429) return "RATE_LIMIT";
        return "API_ERROR";
    }

    private static String friendlyHttpError(int code, String apiMsg, String name) {
        switch (code) {
            case 400:
                return name + " rejected the request: " + (apiMsg.isEmpty() ? "bad request" : apiMsg);
            case 401:
            case 403:
                return name + " rejected the API key (" + code + "). Check the key in Settings.";
            case 402:
                return name + " reports insufficient balance or quota (402).";
            case 404:
                return name + " returned 404 — check the model name and Base URL in Settings" + (apiMsg.isEmpty() ? "." : ": " + apiMsg);
            case 429:
                return name + " rate limit reached. Wait a moment and try again.";
            case 503:
                return name + " is busy right now. Try again in a moment.";
            default:
                return name + " API error (" + code + ")" + (apiMsg.isEmpty() ? "." : ": " + apiMsg);
        }
    }

    private static String readAll(InputStream is) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = is.read(buf)) != -1) bos.write(buf, 0, n);
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
    }

    private static String trimBase(String baseUrl) {
        String b = baseUrl == null ? "" : baseUrl.trim();
        while (b.endsWith("/")) b = b.substring(0, b.length() - 1);
        return b;
    }

    private static String hostOf(String baseUrl) {
        try {
            String h = new URL(trimBase(baseUrl)).getHost();
            return h == null || h.isEmpty() ? trimBase(baseUrl) : h;
        } catch (Exception e) {
            return trimBase(baseUrl);
        }
    }

    private static String chatUrl(String baseUrl) {
        String b = trimBase(baseUrl);
        if (b.endsWith("/chat/completions")) return b;
        return b + "/chat/completions";
    }

    private static String anthropicMessagesUrl(String baseUrl) {
        String b = trimBase(baseUrl);
        if (b.endsWith("/messages")) return b;
        return b + "/messages";
    }

    private static String modelsUrl(String baseUrl, String mode) {
        String b = trimBase(baseUrl);
        if (b.endsWith("/chat/completions")) b = b.substring(0, b.length() - "/chat/completions".length());
        if (b.endsWith("/messages")) b = b.substring(0, b.length() - "/messages".length());
        if (b.endsWith("/models")) return b;
        return b + "/models";
    }

    /* ------------------------------ models / test ------------------------------ */

    static JSONObject fetchModels(JSONObject cfg) {
        JSONObject out = new JSONObject();
        HttpURLConnection conn = null;
        try {
            String mode = cfgStr(cfg, "mode", "openai");
            String name = cfgStr(cfg, "name", "The provider");
            String apiKey = cfgStr(cfg, "apiKey", "");
            String baseUrl = cfgStr(cfg, "baseUrl", "");
            URL url = new URL(modelsUrl(baseUrl, mode));
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(20000);
            conn.setRequestProperty("Accept", "application/json");
            if ("anthropic".equals(mode)) {
                conn.setRequestProperty("x-api-key", apiKey);
                conn.setRequestProperty("anthropic-version", ANTHROPIC_VERSION);
            } else if (!apiKey.isEmpty()) {
                conn.setRequestProperty("Authorization", "Bearer " + apiKey);
            }
            conn.setRequestProperty("User-Agent", "DeepSeekIDE-Mobile/0.2.2");
            int code = conn.getResponseCode();
            InputStream is = code >= 200 && code < 300 ? conn.getInputStream() : conn.getErrorStream();
            String raw = is != null ? readAll(is) : "";
            if (code < 200 || code >= 300) {
                out.put("ok", false).put("status", code).put("error", friendlyHttpError(code, parseApiError(raw), name));
                return out;
            }
            JSONArray models = new JSONArray();
            try {
                JSONObject obj = new JSONObject(raw);
                JSONArray data = obj.optJSONArray("data");
                if (data == null) data = obj.optJSONArray("models");
                if (data != null) {
                    for (int i = 0; i < data.length(); i++) {
                        Object item = data.opt(i);
                        String id = null;
                        if (item instanceof String) {
                            id = (String) item;
                        } else if (item instanceof JSONObject) {
                            JSONObject m = (JSONObject) item;
                            id = optStr(m, "id");
                            if (id == null || id.isEmpty()) id = optStr(m, "name");
                            if (id == null || id.isEmpty()) id = optStr(m, "model");
                        }
                        if (id != null && !id.isEmpty()) {
                            if (id.startsWith("models/")) id = id.substring("models/".length());
                            models.put(id);
                        }
                    }
                }
            } catch (Exception ignored) { }
            out.put("ok", true).put("models", models);
        } catch (SocketTimeoutException e) {
            try { out.put("ok", false).put("status", 0).put("error", "Connection timed out. Check your internet connection."); } catch (Exception ignored) { }
        } catch (Exception e) {
            try {
                out.put("ok", false).put("status", 0).put("error", "Connection failed: " + (e.getMessage() == null ? e.toString() : e.getMessage()));
            } catch (Exception ignored) { }
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) { }
            }
        }
        return out;
    }

    static JSONObject testConnection(JSONObject cfg) {
        JSONObject out = new JSONObject();
        try {
            String mode = cfgStr(cfg, "mode", "openai");
            String name = cfgStr(cfg, "name", "The provider");
            String apiKey = cfgStr(cfg, "apiKey", "");
            String baseUrl = cfgStr(cfg, "baseUrl", "");
            boolean requiresKey = cfg.optBoolean("requiresKey", true);
            if (requiresKey && apiKey.isEmpty()) {
                out.put("ok", false).put("error", "Enter your " + name + " API key first.");
                return out;
            }
            if (baseUrl.isEmpty()) {
                out.put("ok", false).put("error", "Enter the server base URL first.");
                return out;
            }
            JSONObject list = fetchModels(cfg);
            if (list.optBoolean("ok")) {
                out.put("ok", true).put("models", list.optJSONArray("models"));
                return out;
            }
            int status = list.optInt("status", 0);
            String model = cfgStr(cfg, "model", "");
            // Some OpenAI-compatible servers don't implement GET /models — try a tiny chat.
            if (!"anthropic".equals(mode) && (status == 404 || status == 405) && !model.isEmpty()) {
                String chatErr = testChat(cfg);
                if (chatErr == null) {
                    out.put("ok", true).put("models", new JSONArray());
                    return out;
                }
                out.put("ok", false).put("error", chatErr);
                return out;
            }
            out.put("ok", false).put("error", list.optString("error", "Connection failed."));
        } catch (Exception e) {
            try { out.put("ok", false).put("error", "Connection failed: " + (e.getMessage() == null ? e.toString() : e.getMessage())); } catch (Exception ignored) { }
        }
        return out;
    }

    private static String testChat(JSONObject cfg) {
        HttpURLConnection conn = null;
        try {
            String mode = cfgStr(cfg, "mode", "openai");
            String name = cfgStr(cfg, "name", "The provider");
            String apiKey = cfgStr(cfg, "apiKey", "");
            String baseUrl = cfgStr(cfg, "baseUrl", "");
            String model = cfgStr(cfg, "model", "");
            boolean anthropic = "anthropic".equals(mode);
            URL url = new URL(anthropic ? anthropicMessagesUrl(baseUrl) : chatUrl(baseUrl));
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(30000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setRequestProperty("Accept", "application/json");
            JSONObject body = new JSONObject();
            body.put("model", model);
            if (anthropic) {
                conn.setRequestProperty("x-api-key", apiKey);
                conn.setRequestProperty("anthropic-version", ANTHROPIC_VERSION);
                body.put("max_tokens", 16);
            } else {
                if (!apiKey.isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + apiKey);
                body.put("stream", false);
            }
            body.put("messages", new JSONArray().put(new JSONObject().put("role", "user").put("content", "Reply with the single word: OK")));
            byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(payload);
                os.flush();
            }
            int code = conn.getResponseCode();
            InputStream is = code >= 200 && code < 300 ? conn.getInputStream() : conn.getErrorStream();
            String raw = is != null ? readAll(is) : "";
            if (code < 200 || code >= 300) return friendlyHttpError(code, parseApiError(raw), name);
            return null;
        } catch (Exception e) {
            return "Connection failed: " + (e.getMessage() == null ? e.toString() : e.getMessage());
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) { }
            }
        }
    }
}
