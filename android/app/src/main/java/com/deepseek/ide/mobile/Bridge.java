package com.deepseek.ide.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.util.Arrays;

/**
 * JavaScript bridge exposed to the bundled mobile IDE UI as `window.NativeIDE`.
 * Methods are called from WebView's JavaBridge thread (never the UI thread),
 * so synchronous file work is safe; network work is handed to background
 * threads. Every method returns a JSON string so the JS side can `JSON.parse`.
 *
 * Settings are stored per provider in SharedPreferences as JSON maps
 * (`keys`, `models`) plus the active `provider`, `customBaseUrl` and `thinking`.
 * API keys never leave the device except in requests to the chosen provider.
 */
final class Bridge {
    private final Context context;
    private final WebView webView;
    private final Workspace workspace;
    private final DeepSeekClient client;
    private final SharedPreferences prefs;

    Bridge(MainActivity activity, Workspace workspace, DeepSeekClient client) {
        this.context = activity.getApplicationContext();
        this.webView = activity.getWebView();
        this.workspace = workspace;
        this.client = client;
        this.prefs = context.getSharedPreferences("deepseek_ide", Context.MODE_PRIVATE);
    }

    /* ------------------------------ settings ------------------------------ */

    @JavascriptInterface
    public String getSettings() {
        JSONObject out = new JSONObject();
        try {
            migrateLegacySettings();
            out.put("ok", true);
            out.put("provider", prefs.getString("provider", "deepseek-api"));
            out.put("keys", readObject(prefs.getString("keys", "{}")));
            out.put("models", readObject(prefs.getString("models", "{}")));
            out.put("customBaseUrl", prefs.getString("customBaseUrl", ""));
            out.put("thinking", prefs.getBoolean("thinking", false));
            out.put("version", context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionName);
        } catch (Exception e) {
            err(out, e);
        }
        return out.toString();
    }

    /** Earlier versions stored a single DeepSeek API key/base/model directly. */
    private void migrateLegacySettings() {
        if (prefs.contains("provider")) return;
        JSONObject keys = new JSONObject();
        JSONObject models = new JSONObject();
        try {
            String legacyKey = prefs.getString("apiKey", "").trim();
            if (!legacyKey.isEmpty()) keys.put("deepseek-api", legacyKey);
            String legacyModel = prefs.getString("model", "").trim();
            if (!legacyModel.isEmpty()) models.put("deepseek-api", legacyModel);
        } catch (Exception ignored) { }
        SharedPreferences.Editor ed = prefs.edit();
        ed.putString("provider", "deepseek-api");
        ed.putString("keys", keys.toString());
        ed.putString("models", models.toString());
        ed.putString("customBaseUrl", "");
        ed.apply();
    }

    @JavascriptInterface
    public String saveSettings(String json) {
        JSONObject out = new JSONObject();
        try {
            JSONObject in = new JSONObject(json == null ? "{}" : json);
            SharedPreferences.Editor ed = prefs.edit();
            if (in.has("provider")) {
                String p = in.optString("provider", "deepseek-api").trim();
                ed.putString("provider", p.isEmpty() ? "deepseek-api" : p);
            }
            if (in.has("keys")) ed.putString("keys", cleanMap(in.optJSONObject("keys")).toString());
            if (in.has("models")) ed.putString("models", cleanMap(in.optJSONObject("models")).toString());
            if (in.has("customBaseUrl")) {
                String b = in.optString("customBaseUrl", "").trim();
                while (b.endsWith("/")) b = b.substring(0, b.length() - 1);
                ed.putString("customBaseUrl", b);
            }
            if (in.has("thinking")) ed.putBoolean("thinking", in.optBoolean("thinking", false));
            ed.apply();
            out.put("ok", true);
        } catch (Exception e) {
            err(out, e);
        }
        return out.toString();
    }

    private static JSONObject cleanMap(JSONObject in) {
        JSONObject out = new JSONObject();
        if (in == null) return out;
        java.util.Iterator<String> it = in.keys();
        while (it.hasNext()) {
            String k = it.next();
            String v = in.optString(k, "").trim();
            if (!v.isEmpty()) {
                try { out.put(k, v); } catch (Exception ignored) { }
            }
        }
        return out;
    }

    private static JSONObject readObject(String raw) {
        try {
            return new JSONObject(raw == null || raw.isEmpty() ? "{}" : raw);
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    /* ------------------------------ workspace ------------------------------ */

    @JavascriptInterface
    public String getTree() {
        JSONObject out = new JSONObject();
        try {
            // Wrap in an object so the JS side gets { ok, tree }.
            out.put("ok", true);
            out.put("tree", workspace.tree());
        } catch (Exception e) {
            err(out, e);
        }
        return out.toString();
    }

    @JavascriptInterface
    public String readFile(String path) {
        return workspace.read(path).toString();
    }

    @JavascriptInterface
    public String writeFile(String path, String content) {
        return workspace.write(path, content).toString();
    }

    @JavascriptInterface
    public String applyEdits(String editsJson) {
        return workspace.apply(editsJson).toString();
    }

    @JavascriptInterface
    public String deletePath(String path) {
        return workspace.delete(path).toString();
    }

    @JavascriptInterface
    public String listBackups() {
        JSONObject out = new JSONObject();
        try {
            JSONArray arr = new JSONArray();
            File backupsRoot = new File(context.getFilesDir(), "backups");
            File[] dirs = backupsRoot.listFiles(File::isDirectory);
            if (dirs != null) {
                Arrays.sort(dirs, (a, b) -> b.getName().compareTo(a.getName()));
                for (File d : dirs) {
                    JSONArray files = new JSONArray();
                    collectFiles(d, d, files);
                    JSONObject b = new JSONObject();
                    b.put("id", d.getName());
                    b.put("files", files);
                    arr.put(b);
                }
            }
            out.put("ok", true);
            out.put("backups", arr);
        } catch (Exception e) {
            err(out, e);
        }
        return out.toString();
    }

    private static void collectFiles(File base, File dir, JSONArray out) {
        File[] kids = dir.listFiles();
        if (kids == null) return;
        for (File k : kids) {
            if (k.isDirectory()) {
                collectFiles(base, k, out);
            } else {
                String rel = base.toPath().relativize(k.toPath()).toString().replace(File.separatorChar, '/');
                out.put(rel);
            }
        }
    }

    /* ------------------------------ chat ------------------------------ */

    @JavascriptInterface
    public void sendChat(int requestId, String historyJson, String configJson) {
        try {
            JSONArray history = new JSONArray(historyJson == null ? "[]" : historyJson);
            JSONObject cfg = new JSONObject(configJson == null ? "{}" : configJson);
            String name = cfg.optString("name", "The provider");
            boolean requiresKey = cfg.optBoolean("requiresKey", true);
            String apiKey = cfg.optString("apiKey", "").trim();
            if (requiresKey && apiKey.isEmpty()) {
                emitError(requestId, "NO_API_KEY", "Add your " + name + " API key in Settings first.");
                return;
            }
            cfg.put("apiKey", apiKey);
            client.send(requestId, cfg, history);
        } catch (Exception e) {
            emitError(requestId, "ERROR", message(e));
        }
    }

    @JavascriptInterface
    public void cancelChat() {
        client.cancel();
    }

    @JavascriptInterface
    public void testConnection(int requestId, String configJson) {
        Thread t = new Thread(() -> {
            JSONObject result;
            try {
                result = DeepSeekClient.testConnection(new JSONObject(configJson == null ? "{}" : configJson));
            } catch (Exception e) {
                result = new JSONObject();
                try {
                    result.put("ok", false).put("error", message(e));
                } catch (Exception ignored) { }
            }
            try {
                result.put("requestId", requestId);
            } catch (Exception ignored) { }
            final String js = "window.__nativeTestResult && window.__nativeTestResult(" + safeJs(result.toString()) + ");";
            webView.post(() -> {
                try { webView.evaluateJavascript(js, null); } catch (Exception ignored) { }
            });
        }, "deepseek-test");
        t.setDaemon(true);
        t.start();
    }

    /* ------------------------------ helpers ------------------------------ */

    private void emitError(int requestId, String code, String message) {
        try {
            JSONObject ev = new JSONObject();
            ev.put("type", "error");
            ev.put("requestId", requestId);
            ev.put("code", code);
            ev.put("message", message);
            final String js = "window.__nativeChatEvent && window.__nativeChatEvent(" + safeJs(ev.toString()) + ");";
            webView.post(() -> {
                try { webView.evaluateJavascript(js, null); } catch (Exception ignored) { }
            });
        } catch (Exception ignored) { }
    }

    private static void err(JSONObject out, Exception e) {
        try {
            out.put("ok", false).put("error", message(e));
        } catch (Exception ignored) { }
    }

    private static String message(Exception e) {
        String m = e.getMessage();
        return (m == null || m.trim().isEmpty()) ? e.toString() : m;
    }

    private static String safeJs(String json) {
        return json.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029");
    }
}
