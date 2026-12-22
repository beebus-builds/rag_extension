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
            out.put("ok", true);
            out.put("apiKey", prefs.getString("apiKey", ""));
            out.put("baseUrl", prefs.getString("baseUrl", DeepSeekClient.DEFAULT_BASE_URL));
            out.put("model", prefs.getString("model", DeepSeekClient.DEFAULT_MODEL));
            out.put("thinking", prefs.getBoolean("thinking", false));
            out.put("defaultBaseUrl", DeepSeekClient.DEFAULT_BASE_URL);
            out.put("defaultModel", DeepSeekClient.DEFAULT_MODEL);
            out.put("version", context.getPackageManager().getPackageInfo(context.getPackageName(), 0).versionName);
        } catch (Exception e) {
            err(out, e);
        }
        return out.toString();
    }

    @JavascriptInterface
    public String saveSettings(String json) {
        JSONObject out = new JSONObject();
        try {
            JSONObject in = new JSONObject(json == null ? "{}" : json);
            SharedPreferences.Editor ed = prefs.edit();
            if (in.has("apiKey")) ed.putString("apiKey", in.optString("apiKey", "").trim());
            if (in.has("baseUrl")) {
                String b = in.optString("baseUrl", "").trim();
                ed.putString("baseUrl", b.isEmpty() ? DeepSeekClient.DEFAULT_BASE_URL : b);
            }
            if (in.has("model")) {
                String m = in.optString("model", "").trim();
                ed.putString("model", m.isEmpty() ? DeepSeekClient.DEFAULT_MODEL : m);
            }
            if (in.has("thinking")) ed.putBoolean("thinking", in.optBoolean("thinking", false));
            ed.apply();
            out.put("ok", true);
        } catch (Exception e) {
            err(out, e);
        }
        return out.toString();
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
    public void sendChat(int requestId, String historyJson) {
        try {
            JSONArray history = new JSONArray(historyJson == null ? "[]" : historyJson);
            String apiKey = prefs.getString("apiKey", "");
            String baseUrl = prefs.getString("baseUrl", DeepSeekClient.DEFAULT_BASE_URL);
            String model = prefs.getString("model", DeepSeekClient.DEFAULT_MODEL);
            boolean thinking = prefs.getBoolean("thinking", false);
            if (apiKey == null || apiKey.trim().isEmpty()) {
                emitError(requestId, "NO_API_KEY", "Add your DeepSeek API key in Settings first.");
                return;
            }
            client.send(requestId, apiKey, baseUrl, model, thinking, history);
        } catch (Exception e) {
            emitError(requestId, "ERROR", message(e));
        }
    }

    @JavascriptInterface
    public void cancelChat() {
        client.cancel();
    }

    @JavascriptInterface
    public void testConnection(int requestId, String apiKey, String baseUrl) {
        Thread t = new Thread(() -> {
            JSONObject result = DeepSeekClient.testConnection(apiKey, baseUrl);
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
