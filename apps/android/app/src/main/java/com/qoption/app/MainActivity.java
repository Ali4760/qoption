package com.qoption.app;

import android.Manifest;
import android.app.AlertDialog;
import android.app.NotificationManager;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.service.notification.StatusBarNotification;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import androidx.activity.ComponentActivity;
import androidx.activity.OnBackPressedCallback;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import com.google.firebase.messaging.FirebaseMessaging;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;

public final class MainActivity extends ComponentActivity {
    static final String ORIGIN = "https://qoption-6c226.web.app";
    private static final String HOME = ORIGIN + "/trade";
    private static final int REQUEST_NOTIFICATIONS = 100;
    private static final int SAVE_CSV = 101;
    private static final int REQUEST_INSTALL_PERMISSION = 102;
    private static final int MAX_CSV_LENGTH = 512 * 1024;
    private static final long MAX_APK_BYTES = 128L * 1024 * 1024;
    private static final long EXPORT_LIFETIME_MS = 24L * 60 * 60 * 1000;
    private static final long EXIT_WINDOW_MS = 2000L;
    private static final long EXIT_FADE_MS = 250L;

    private FrameLayout root;
    private WebView site;
    private View connectionError;
    private TextView exitHint;
    private String failedUrl;
    private JavaScriptReplyProxy registrationReply;
    private JavaScriptReplyProxy updateReply;
    private boolean tokenInFlight;
    private volatile boolean updateInFlight;
    private File pendingExport;
    private Uri pendingInstallUri;
    private long lastBackPressMs;
    private final Handler exitHandler = new Handler(Looper.getMainLooper());
    private final Runnable hideExitHint = this::fadeOutExitHint;
    private final BroadcastReceiver tokenListener = new BroadcastReceiver() {
        @Override public void onReceive(Context context, Intent intent) { synchronizeToken(); }
    };

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        QoptionMessagingService.createChannel(this);
        ContextCompat.registerReceiver(this, tokenListener, new IntentFilter(QoptionMessagingService.TOKEN_CHANGED),
            ContextCompat.RECEIVER_NOT_EXPORTED);

        root = new FrameLayout(this);
        root.setBackgroundColor(getColor(R.color.app_background));
        site = new WebView(this);
        root.addView(site, new FrameLayout.LayoutParams(-1, -1));
        connectionError = connectionErrorView();
        root.addView(connectionError, new FrameLayout.LayoutParams(-1, -1));
        exitHint = exitHintView();
        FrameLayout.LayoutParams hintLayout = new FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        hintLayout.bottomMargin = Math.round(28 * getResources().getDisplayMetrics().density);
        root.addView(exitHint, hintLayout);
        setContentView(root);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                android.graphics.Insets safe = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                android.graphics.Insets keyboard = insets.getInsets(WindowInsets.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, Math.max(safe.bottom, keyboard.bottom));
                return insets;
            });
        }
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() { handleBack(); }
        });

        site.getSettings().setJavaScriptEnabled(true);
        site.getSettings().setDomStorageEnabled(true);
        site.getSettings().setAllowFileAccess(false);
        site.getSettings().setAllowContentAccess(false);
        site.getSettings().setMixedContentMode(android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        site.setBackgroundColor(getColor(R.color.app_background));
        site.setWebViewClient(new SiteNavigation());
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(site, "QoptionAndroid", Collections.singleton(ORIGIN),
                (view, message, origin, mainFrame, reply) -> {
                    if (mainFrame && isSite(origin)) receive(message.getData(), reply);
                });
        }

        if (state != null) {
            String pendingPath = state.getString("pendingExport");
            if (pendingPath != null) pendingExport = new File(pendingPath);
        }
        boolean restoring = state != null && !isNotification(getIntent()) && site.restoreState(state) != null;
        if (!restoring) open(getIntent());
    }

    private static boolean isSite(Uri uri) {
        return uri != null && "https".equalsIgnoreCase(uri.getScheme())
            && "qoption-6c226.web.app".equalsIgnoreCase(uri.getHost())
            && (uri.getPort() == -1 || uri.getPort() == 443) && uri.getUserInfo() == null;
    }

    private boolean isNotification(Intent intent) {
        String id = intent == null ? null : intent.getStringExtra(QoptionMessagingService.INBOX);
        return id != null && id.matches("[A-Za-z0-9_-]{1,128}");
    }

    private void open(Intent intent) {
        if (isNotification(intent)) {
            String id = intent.getStringExtra(QoptionMessagingService.INBOX);
            intent.removeExtra(QoptionMessagingService.INBOX);
            site.loadUrl(Uri.parse(HOME).buildUpon().appendQueryParameter("androidNotification", id).toString());
        } else {
            site.loadUrl(HOME);
        }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (isNotification(intent)) open(intent);
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        site.saveState(state);
        if (pendingExport != null) state.putString("pendingExport", pendingExport.getPath());
        super.onSaveInstanceState(state);
    }

    @Override protected void onResume() {
        super.onResume();
        site.onResume();
        checkRelease();
        synchronizeToken();
    }

    @Override protected void onPause() {
        site.onPause();
        super.onPause();
    }

    @Override protected void onDestroy() {
        exitHandler.removeCallbacks(hideExitHint);
        if (exitHint != null) exitHint.animate().cancel();
        unregisterReceiver(tokenListener);
        registrationReply = null;
        updateReply = null;
        pendingInstallUri = null;
        root.removeView(site);
        site.destroy();
        super.onDestroy();
    }

    private void checkRelease() {
        site.evaluateJavascript("window.dispatchEvent(new Event('qoption-android-resume'))", null);
    }

    private void handleBack() {
        if (connectionError.getVisibility() == View.VISIBLE || !isSite(Uri.parse(site.getUrl() == null ? "" : site.getUrl()))) {
            navigateBack();
            return;
        }
        site.evaluateJavascript("window.dispatchEvent(new Event('qoption-android-back',{cancelable:true}))",
            handled -> { if (!"false".equals(handled)) navigateBack(); });
    }

    private void navigateBack() {
        if (site.canGoBack()) {
            site.goBack();
            return;
        }
        long now = SystemClock.elapsedRealtime();
        if (lastBackPressMs != 0L && now - lastBackPressMs <= EXIT_WINDOW_MS) {
            exitHandler.removeCallbacks(hideExitHint);
            finish();
            return;
        }
        lastBackPressMs = now;
        showExitHint();
    }

    private TextView exitHintView() {
        float density = getResources().getDisplayMetrics().density;
        GradientDrawable background = new GradientDrawable();
        background.setColor(0xEB152334);
        background.setCornerRadius(999f * density);
        background.setStroke(Math.max(1, Math.round(density)), 0x4594B2D0);

        TextView pill = new TextView(this);
        pill.setText("Press back again to exit");
        pill.setTextColor(0xFFEAF2FF);
        pill.setTextSize(13);
        pill.setBackground(background);
        pill.setPadding(Math.round(18 * density), Math.round(10 * density), Math.round(18 * density), Math.round(10 * density));
        pill.setElevation(6 * density);
        pill.setVisibility(View.GONE);
        pill.setAlpha(0f);
        return pill;
    }

    private void showExitHint() {
        exitHandler.removeCallbacks(hideExitHint);
        exitHint.animate().cancel();
        exitHint.setVisibility(View.VISIBLE);
        if (exitHint.getAlpha() < 1f) {
            exitHint.animate().alpha(1f).setDuration(150L).start();
        }
        exitHandler.postDelayed(hideExitHint, EXIT_WINDOW_MS - EXIT_FADE_MS);
    }

    private void fadeOutExitHint() {
        exitHint.animate()
            .alpha(0f)
            .setDuration(EXIT_FADE_MS)
            .withEndAction(() -> exitHint.setVisibility(View.GONE))
            .start();
    }

    private final class SiteNavigation extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri url = request.getUrl();
            if (!request.isForMainFrame() || isSite(url)) return false;
            String scheme = url.getScheme();
            if ("https".equalsIgnoreCase(scheme) || "mailto".equalsIgnoreCase(scheme) || "tel".equalsIgnoreCase(scheme)) {
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, url));
                } catch (android.content.ActivityNotFoundException ignored) {
                    Toast.makeText(MainActivity.this, "No app can open this link.", Toast.LENGTH_SHORT).show();
                }
            }
            return true;
        }

        @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
            registrationReply = null;
            updateReply = null;
            connectionError.setVisibility(View.GONE);
        }

        @Override public void onPageFinished(WebView view, String url) {
            if (isSite(Uri.parse(url))) checkRelease();
        }

        @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (request.isForMainFrame()) showConnectionError(request.getUrl());
        }

        @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse error) {
            if (request.isForMainFrame() && error.getStatusCode() >= 500) showConnectionError(request.getUrl());
        }
    }

    private View connectionErrorView() {
        LinearLayout panel = new LinearLayout(this);
        panel.setBackgroundColor(getColor(R.color.app_background));
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setGravity(Gravity.CENTER);
        panel.setVisibility(View.GONE);
        TextView heading = new TextView(this);
        heading.setText("Qoption couldn’t load");
        heading.setTextColor(getColor(android.R.color.white));
        heading.setTextSize(22);
        heading.setGravity(Gravity.CENTER);
        panel.addView(heading);
        TextView detail = new TextView(this);
        detail.setText("Check your internet connection and try again.");
        detail.setTextColor(0xFFB6C6DF);
        detail.setTextSize(15);
        int space = Math.round(16 * getResources().getDisplayMetrics().density);
        detail.setPadding(space, space, space, space);
        detail.setGravity(Gravity.CENTER);
        panel.addView(detail);
        Button retry = new Button(this);
        retry.setText("Retry");
        retry.setOnClickListener(view -> {
            site.loadUrl(failedUrl == null ? HOME : failedUrl);
        });
        panel.addView(retry);
        return panel;
    }

    private void showConnectionError(Uri url) {
        if (isSite(url)) {
            failedUrl = url.toString();
            connectionError.setVisibility(View.VISIBLE);
        }
    }

    private void receive(String raw, JavaScriptReplyProxy reply) {
        if (raw == null || raw.length() > MAX_CSV_LENGTH + 4096) return;
        try {
            JSONObject message = new JSONObject(raw);
            switch (message.optString("command")) {
                case "signIn":
                    String uid = message.optString("uid");
                    if (!uid.isEmpty() && uid.length() <= 128) beginNotifications(uid, reply);
                    break;
                case "signOut":
                    registrationReply = null;
                    QoptionMessagingService.settings(this).edit().remove(QoptionMessagingService.ACCOUNT).apply();
                    QoptionMessagingService.notificationManager(this).cancelAll();
                    break;
                case "notificationSettings":
                    Intent settings = Build.VERSION.SDK_INT >= 26
                        ? new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())
                        : new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getPackageName(), null));
                    startActivity(settings);
                    break;
                case "syncNotifications":
                    syncActiveNotifications(message.optJSONArray("ids"), message.optBoolean("complete", false));
                    break;
                case "getAppInfo":
                    sendAppInfo(reply);
                    break;
                case "downloadAppUpdate":
                    downloadAppUpdate(message.optString("url"), reply);
                    break;
                case "csv":
                    export(message.optString("filename"), message.optString("csv"));
                    break;
                default:
                    break;
            }
        } catch (JSONException | android.content.ActivityNotFoundException ignored) {
            // The website can continue if an optional native action is unavailable.
        }
    }

    private void syncActiveNotifications(JSONArray ids, boolean complete) {
        if (!complete || ids == null) return;
        Set<String> valid = new HashSet<>();
        for (int i = 0; i < ids.length(); i++) {
            String id = ids.optString(i, "");
            if (!id.isEmpty()) valid.add(id);
        }
        NotificationManager manager = QoptionMessagingService.notificationManager(this);
        for (StatusBarNotification active : manager.getActiveNotifications()) {
            if (active.getId() != QoptionMessagingService.ALERT) continue;
            String tag = active.getTag();
            if (tag != null && !valid.contains(tag)) {
                manager.cancel(tag, QoptionMessagingService.ALERT);
            }
        }
    }

    private void beginNotifications(String uid, JavaScriptReplyProxy reply) {
        SharedPreferences preferences = QoptionMessagingService.settings(this);
        if (!uid.equals(preferences.getString(QoptionMessagingService.ACCOUNT, ""))) {
            QoptionMessagingService.notificationManager(this).cancelAll();
            preferences.edit().putString(QoptionMessagingService.ACCOUNT, uid).apply();
        }
        registrationReply = reply;
        if (Build.VERSION.SDK_INT >= 33 && !preferences.getBoolean("permission_requested", false)
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            preferences.edit().putBoolean("permission_requested", true).apply();
            requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, REQUEST_NOTIFICATIONS);
        }
        synchronizeToken();
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request == REQUEST_NOTIFICATIONS) synchronizeToken();
    }

    private void synchronizeToken() {
        if (registrationReply == null || tokenInFlight) return;
        String uid = QoptionMessagingService.settings(this).getString(QoptionMessagingService.ACCOUNT, "");
        if (uid.isEmpty()) return;
        if (!QoptionMessagingService.canNotify(this)) {
            sendRegistration(uid, "");
            return;
        }
        tokenInFlight = true;
        FirebaseMessaging.getInstance().getToken().addOnCompleteListener(task -> {
            tokenInFlight = false;
            if (isDestroyed() || registrationReply == null) return;
            if (!uid.equals(QoptionMessagingService.settings(this).getString(QoptionMessagingService.ACCOUNT, ""))) {
                synchronizeToken();
                return;
            }
            if (QoptionMessagingService.canNotify(this)) sendRegistration(uid, task.isSuccessful() ? task.getResult() : "");
        });
    }

    private void sendRegistration(String uid, String token) {
        JSONObject registration = new JSONObject();
        try {
            registration.put("type", "registration");
            registration.put("uid", uid);
            registration.put("token", token);
            registration.put("installation", QoptionMessagingService.installation(this));
            registrationReply.postMessage(registration.toString());
        } catch (JSONException ignored) {
            // Every field has a primitive value.
        }
    }

    private void export(String filename, String csv) {
        if (!filename.matches("(trade|transaction)-history\\.csv") || csv.length() > MAX_CSV_LENGTH || csv.isEmpty()) {
            Toast.makeText(this, "This CSV couldn’t be exported.", Toast.LENGTH_SHORT).show();
            return;
        }
        new AlertDialog.Builder(this)
            .setTitle("Export history")
            .setItems(new String[] { "Save CSV", "Share CSV" }, (dialog, choice) -> {
                try {
                    File file = cacheCsv(filename, csv);
                    if (choice == 0) {
                        pendingExport = file;
                        Intent save = new Intent(Intent.ACTION_CREATE_DOCUMENT).setType("text/csv")
                            .addCategory(Intent.CATEGORY_OPENABLE).putExtra(Intent.EXTRA_TITLE, filename);
                        startActivityForResult(save, SAVE_CSV);
                    } else {
                        Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".exports", file);
                        Intent share = new Intent(Intent.ACTION_SEND).setType("text/csv").putExtra(Intent.EXTRA_STREAM, uri)
                            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        share.setClipData(ClipData.newRawUri(filename, uri));
                        startActivity(Intent.createChooser(share, "Share CSV"));
                    }
                } catch (IOException | android.content.ActivityNotFoundException error) {
                    Toast.makeText(this, "Couldn’t export this file.", Toast.LENGTH_SHORT).show();
                }
            }).show();
    }

    private File cacheCsv(String filename, String csv) throws IOException {
        File exports = new File(getCacheDir(), "exports");
        File[] oldExports = exports.listFiles();
        if (oldExports != null) {
            for (File folder : oldExports) {
                if (System.currentTimeMillis() - folder.lastModified() < EXPORT_LIFETIME_MS) continue;
                File[] files = folder.listFiles();
                if (files != null) for (File file : files) file.delete();
                folder.delete();
            }
        }
        File folder = new File(exports, UUID.randomUUID().toString());
        if (!folder.mkdirs()) throw new IOException("Export folder could not be created");
        File file = new File(folder, filename);
        try (java.io.FileOutputStream output = new java.io.FileOutputStream(file)) {
            output.write(csv.getBytes(StandardCharsets.UTF_8));
        }
        return file;
    }

    @SuppressWarnings("deprecation")
    private static long legacyVersionCode(PackageInfo info) {
        return info.versionCode;
    }

    private void sendAppInfo(JavaScriptReplyProxy reply) {
        if (reply == null) return;
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            long versionCode = Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : legacyVersionCode(info);
            JSONObject payload = new JSONObject();
            payload.put("type", "appInfo");
            payload.put("versionCode", versionCode);
            payload.put("versionName", info.versionName == null ? "" : info.versionName);
            reply.postMessage(payload.toString());
        } catch (PackageManager.NameNotFoundException | JSONException ignored) {
            // App info stays optional on bridge failure.
        }
    }

    private void sendAppUpdateState(String status, int progress, String note) {
        if (isDestroyed() || updateReply == null) return;
        try {
            JSONObject payload = new JSONObject();
            payload.put("type", "appUpdate");
            payload.put("status", status);
            payload.put("progress", progress);
            if (note != null && !note.isEmpty()) payload.put("message", note);
            updateReply.postMessage(payload.toString());
        } catch (JSONException ignored) {
            // Every field is primitive.
        }
    }

    private void downloadAppUpdate(String rawUrl, JavaScriptReplyProxy reply) {
        updateReply = reply;
        if (rawUrl == null || !rawUrl.startsWith("https://github.com/Ali4760/qoption/releases/")) {
            sendAppUpdateState("error", 0, "Invalid update link.");
            return;
        }
        if (updateInFlight) return;
        updateInFlight = true;
        sendAppUpdateState("downloading", 0, "Starting download…");

        new Thread(() -> {
            HttpURLConnection connection = null;
            File target = null;
            try {
                File dir = new File(getCacheDir(), "updates");
                File[] existing = dir.listFiles();
                if (existing != null) for (File old : existing) old.delete();
                if (!dir.exists() && !dir.mkdirs()) throw new IOException("Could not prepare update folder.");
                target = new File(dir, "Qoption-update.apk");

                String currentUrl = rawUrl;
                for (int hops = 0; hops < 6; hops++) {
                    connection = (HttpURLConnection) new URL(currentUrl).openConnection();
                    connection.setInstanceFollowRedirects(false);
                    connection.setConnectTimeout(15000);
                    connection.setReadTimeout(30000);
                    int code = connection.getResponseCode();
                    if (code >= 300 && code < 400) {
                        String location = connection.getHeaderField("Location");
                        connection.disconnect();
                        connection = null;
                        if (location == null || !location.startsWith("https://")) {
                            throw new IOException("Blocked insecure redirect.");
                        }
                        currentUrl = location;
                        continue;
                    }
                    break;
                }
                if (connection == null) throw new IOException("Too many redirects.");
                int status = connection.getResponseCode();
                if (status < 200 || status >= 300) {
                    throw new IOException("Update server returned HTTP " + status + ".");
                }
                long total = connection.getContentLengthLong();
                if (total > MAX_APK_BYTES) throw new IOException("Update file is too large.");

                try (InputStream input = new BufferedInputStream(connection.getInputStream());
                     FileOutputStream output = new FileOutputStream(target)) {
                    byte[] buffer = new byte[16384];
                    long downloaded = 0L;
                    int lastPercent = -1;
                    int read;
                    while ((read = input.read(buffer)) != -1) {
                        downloaded += read;
                        if (downloaded > MAX_APK_BYTES) throw new IOException("Update file exceeded size limit.");
                        output.write(buffer, 0, read);
                        int pct = total > 0 ? (int) Math.min(99L, (downloaded * 100L) / total) : 0;
                        if (pct != lastPercent) {
                            lastPercent = pct;
                            String label = total > 0 ? "Downloading update (" + pct + "%)…" : "Downloading update…";
                            runOnUiThread(() -> sendAppUpdateState("downloading", pct, label));
                        }
                    }
                }

                Uri apkUri = FileProvider.getUriForFile(MainActivity.this, getPackageName() + ".exports", target);
                runOnUiThread(() -> startInstallPrompt(apkUri));
            } catch (Exception error) {
                if (target != null) target.delete();
                String detail = error.getMessage();
                runOnUiThread(() -> sendAppUpdateState("error", 0,
                    detail == null || detail.isEmpty() ? "Download failed. Try again." : detail));
            } finally {
                if (connection != null) connection.disconnect();
                updateInFlight = false;
            }
        }, "qoption-apk-update").start();
    }

    private void startInstallPrompt(Uri apkUri) {
        if (isDestroyed()) return;
        if (Build.VERSION.SDK_INT >= 26 && !getPackageManager().canRequestPackageInstalls()) {
            pendingInstallUri = apkUri;
            sendAppUpdateState("permission", 100, "Allow Qoption to install updates, then press Back.");
            try {
                startActivityForResult(
                    new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName())),
                    REQUEST_INSTALL_PERMISSION
                );
            } catch (android.content.ActivityNotFoundException error) {
                pendingInstallUri = null;
                sendAppUpdateState("error", 0, "Could not open install permission settings.");
            }
            return;
        }
        launchApkInstaller(apkUri);
    }

    private void launchApkInstaller(Uri apkUri) {
        try {
            Intent install = new Intent(Intent.ACTION_VIEW)
                .setDataAndType(apkUri, "application/vnd.android.package-archive")
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(install);
            sendAppUpdateState("installing", 100, "Tap Update on the Android prompt to finish.");
        } catch (android.content.ActivityNotFoundException error) {
            sendAppUpdateState("error", 0, "No installer available on this device.");
        }
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == REQUEST_INSTALL_PERMISSION) {
            Uri apkUri = pendingInstallUri;
            pendingInstallUri = null;
            if (apkUri != null && (Build.VERSION.SDK_INT < 26 || getPackageManager().canRequestPackageInstalls())) {
                launchApkInstaller(apkUri);
            } else if (apkUri != null) {
                sendAppUpdateState("error", 0, "Install permission was not granted.");
            }
            return;
        }
        if (request != SAVE_CSV || pendingExport == null) return;
        File file = pendingExport;
        pendingExport = null;
        try {
            if (result != RESULT_OK || data == null || data.getData() == null) return;
            try (java.io.FileInputStream input = new java.io.FileInputStream(file);
                    OutputStream output = getContentResolver().openOutputStream(data.getData())) {
                if (output == null) throw new IOException("The destination could not be opened");
                byte[] buffer = new byte[8192];
                int count;
                while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
            }
            Toast.makeText(this, "CSV saved.", Toast.LENGTH_SHORT).show();
        } catch (IOException error) {
            Toast.makeText(this, "Couldn’t save this file.", Toast.LENGTH_SHORT).show();
        } finally {
            file.delete();
        }
    }
}
