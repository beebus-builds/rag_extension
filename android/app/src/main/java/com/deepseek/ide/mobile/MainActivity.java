package com.deepseek.ide.mobile;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/**
 * Single-activity host for the bundled mobile IDE (assets/mobile/index.html).
 * The UI is plain HTML/JS/CSS loaded from app assets; all file, settings and
 * network work goes through the `NativeIDE` JavaScript bridge.
 */
public class MainActivity extends Activity {
    private WebView webView;
    private DeepSeekClient client;

    WebView getWebView() {
        return webView;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        webView = new WebView(this);
        webView.setBackgroundColor(0xFF14161A);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);

        client = new DeepSeekClient(webView);
        Workspace workspace = new Workspace(this);
        webView.addJavascriptInterface(new Bridge(this, workspace, client), "NativeIDE");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null) return false;
                String scheme = uri.getScheme();
                if ("file".equals(scheme)) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, uri));
                } catch (Exception ignored) { }
                return true;
            }
        });
        webView.setWebChromeClient(new WebChromeClient());

        setContentView(webView);
        webView.loadUrl("file:///android_asset/mobile/index.html");
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (webView == null) {
            super.onBackPressed();
            return;
        }
        // Let the UI close drawers / exit edit modes first; it calls
        // `window.__nativeExitApp()` when it wants the activity to finish.
        webView.evaluateJavascript(
                "(function(){ try { return !!(window.__mobileBack && window.__mobileBack()); } catch (e) { return false; } })()",
                value -> {
                    if (!"true".equals(value)) finish();
                });
    }

    /** Called from JS (via a synthetic back request) when the UI is at its root. */
    void exitApp() {
        runOnUiThread(this::finish);
    }

    @Override
    protected void onDestroy() {
        if (client != null) client.cancel();
        if (webView != null) {
            webView.removeJavascriptInterface("NativeIDE");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
