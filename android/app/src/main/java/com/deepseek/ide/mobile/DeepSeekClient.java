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
 * Calls the official DeepSeek API (OpenAI-compatible Chat Completions with
 * stream=true) from a background thread and forwards SSE deltas to the WebView
 * via window.__nativeChatEvent(event).
 * Docs: https://api-docs.deepseek.com/ (base https://api.deepseek.com,
 * models deepseek-flash / deepseek-v4-pro, thinking: {type: enabled|disabled}).
 */
final class DeepSeekClient {
    static final String DEFAULT_BASE_URL = "https://api.deepseek.com";
    static final String DEFAULT_MODEL = "deepseek-flash";

    private static final String SYSTEM_PROMPT =
            "You are DeepSeek working as a coding assistant inside a local IDE. "
            + "Follow the [DeepSeek IDE instructions] in the user's message exactly whenever you propose file changes. "
            + "When you are only answering a question, do not emit edit blocks.";

    private final WebView webView;
    private volatile HttpURLConnection activeConn;
    private volatile Thread thread;
    private final AtomicBoolean cancelled = new AtomicBoolean(false);

    DeepSeekClient(WebView webView) {
        this.webView = webView;
    }

    void send(int requestId, String apiKey, String baseUrl, String model, boolean thinking, JSONArray history) {
        cancel();
        cancelled.set(false);
        Thread t = new Thread(() -> run(requestId, apiKey, baseUrl, model, thinking, history), "deepseek-chat");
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

    /* ------------------------------ request ------------------------------ */

    private void run(int requestId, String apiKey, String baseUrl, String model, boolean thinking, JSONArray history) {
        HttpURLConnection conn = null;
        String baseForError = trimBase(baseUrl);
        try {
            if (apiKey == null || apiKey.trim().isEmpty()) {
                emitError(requestId, "NO_API_KEY", "Add your DeepSeek API key in Settings first.");
                return;
            }
            URL url = new URL(chatUrl(baseUrl));
            conn = (HttpURLConnection) url.openConnection();
            activeConn = conn;
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(20000);
            conn.setReadTimeout(300000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setRequestProperty("Accept", "text/event-stream");
            conn.setRequestProperty("Authorization", "Bearer " + apiKey.trim());
            conn.setRequestProperty("User-Agent", "DeepSeekIDE-Mobile/0.2");

            JSONObject body = new JSONObject();
            body.put("model", model == null || model.trim().isEmpty() ? DEFAULT_MODEL : model.trim());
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
            body.put("thinking", new JSONObject().put("type", thinking ? "enabled" : "disabled"));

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
                String errCode;
                if (code == 401) errCode = "BAD_KEY";
                else if (code == 402) errCode = "NO_BALANCE";
                else if (code == 429) errCode = "RATE_LIMIT";
                else errCode = "API_ERROR";
                emitError(requestId, errCode, friendlyHttpError(code, apiMsg));
                return;
            }

            if (contentType != null && contentType.toLowerCase(Locale.US).contains("application/json")) {
                String raw = readAll(is);
                JSONObject obj = new JSONObject(raw);
                if (obj.has("error") && !obj.isNull("error")) {
                    emitError(requestId, "API_ERROR", parseApiError(raw));
                    return;
                }
                String content = extractNonStreamContent(obj);
                if (content == null) content = "";
                emitDone(requestId, content, null, obj.optJSONObject("usage"));
                return;
            }

            StringBuilder full = new StringBuilder();
            StringBuilder reasoning = new StringBuilder();
            long lastEmit = 0;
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
                        emitError(requestId, "API_ERROR", parseApiError(data));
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
                    if (rc != null && !rc.isEmpty()) {
                        reasoning.append(rc);
                        if (!thinkingNotified) {
                            thinkingNotified = true;
                            emit(new JSONObject().put("type", "thinking").put("requestId", requestId));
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
            emitDone(requestId, full.toString(), finishReason, lastUsage);
        } catch (SocketTimeoutException e) {
            if (cancelled.get()) emitError(requestId, "CANCELLED", "Stopped.");
            else emitError(requestId, "TIMEOUT", "DeepSeek took too long to respond. Check your connection and try again.");
        } catch (IOException e) {
            if (cancelled.get()) {
                emitError(requestId, "CANCELLED", "Stopped.");
            } else {
                String detail = e.getMessage() == null ? "" : " (" + e.getMessage() + ")";
                emitError(requestId, "NETWORK",
                        "Could not reach DeepSeek at " + baseForError + detail + ". Check your internet connection and the Base URL in Settings.");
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

    /* ------------------------------ events ------------------------------ */

    private void emitDelta(int requestId, String text) {
        try {
            emit(new JSONObject().put("type", "delta").put("requestId", requestId).put("text", text));
        } catch (Exception ignored) { }
    }

    private void emitDone(int requestId, String reply, String finishReason, JSONObject usage) {
        try {
            JSONObject ev = new JSONObject();
            ev.put("type", "done");
            ev.put("requestId", requestId);
            ev.put("reply", reply == null ? "" : reply);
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
            }
            String m = optStr(obj, "message");
            if (m != null && !m.isEmpty()) return m;
        } catch (Exception ignored) { }
        String t = raw.trim();
        return t.length() > 300 ? t.substring(0, 300) + "…" : t;
    }

    private static String friendlyHttpError(int code, String apiMsg) {
        switch (code) {
            case 401:
                return "Invalid API key. Check the key in Settings.";
            case 402:
                return "Insufficient balance on your DeepSeek account. Top up at platform.deepseek.com.";
            case 429:
                return "Rate limit reached. Wait a moment and try again.";
            case 400:
                return "DeepSeek rejected the request: " + (apiMsg.isEmpty() ? "bad request" : apiMsg);
            case 404:
                return "Endpoint not found (404). Check the Base URL in Settings" + (apiMsg.isEmpty() ? "." : ": " + apiMsg);
            case 503:
                return "DeepSeek's servers are busy right now. Try again in a moment.";
            default:
                return "DeepSeek API error (" + code + ")" + (apiMsg.isEmpty() ? "." : ": " + apiMsg);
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
        if (b.isEmpty()) b = DEFAULT_BASE_URL;
        while (b.endsWith("/")) b = b.substring(0, b.length() - 1);
        return b;
    }

    private static String chatUrl(String baseUrl) {
        String b = trimBase(baseUrl);
        if (b.endsWith("/chat/completions")) return b;
        return b + "/chat/completions";
    }

    private static String modelsUrl(String baseUrl) {
        String b = trimBase(baseUrl);
        if (b.endsWith("/chat/completions")) b = b.substring(0, b.length() - "/chat/completions".length());
        if (b.endsWith("/models")) return b;
        return b + "/models";
    }

    /* ------------------------------ key test ------------------------------ */

    static JSONObject testConnection(String apiKey, String baseUrl) {
        JSONObject out = new JSONObject();
        HttpURLConnection conn = null;
        try {
            if (apiKey == null || apiKey.trim().isEmpty()) {
                out.put("ok", false).put("error", "Enter your API key first.");
                return out;
            }
            if (baseUrl == null || baseUrl.trim().isEmpty()) baseUrl = DEFAULT_BASE_URL;
            URL url = new URL(modelsUrl(baseUrl));
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(20000);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("Authorization", "Bearer " + apiKey.trim());
            conn.setRequestProperty("User-Agent", "DeepSeekIDE-Mobile/0.2");
            int code = conn.getResponseCode();
            InputStream is = code >= 200 && code < 300 ? conn.getInputStream() : conn.getErrorStream();
            String raw = is != null ? readAll(is) : "";
            if (code < 200 || code >= 300) {
                out.put("ok", false).put("error", friendlyHttpError(code, parseApiError(raw)));
                return out;
            }
            JSONArray models = new JSONArray();
            JSONArray data = new JSONObject(raw).optJSONArray("data");
            if (data != null) {
                for (int i = 0; i < data.length(); i++) {
                    JSONObject m = data.optJSONObject(i);
                    if (m != null) {
                        String id = optStr(m, "id");
                        if (id != null && !id.isEmpty()) models.put(id);
                    }
                }
            }
            out.put("ok", true).put("models", models);
        } catch (SocketTimeoutException e) {
            try { out.put("ok", false).put("error", "Connection timed out. Check your internet connection."); } catch (Exception ignored) { }
        } catch (Exception e) {
            try {
                out.put("ok", false).put("error", "Connection failed: " + (e.getMessage() == null ? e.toString() : e.getMessage()));
            } catch (Exception ignored) { }
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) { }
            }
        }
        return out;
    }
}
