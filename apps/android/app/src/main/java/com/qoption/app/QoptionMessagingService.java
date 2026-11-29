package com.qoption.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.util.Map;
import java.util.UUID;

public final class QoptionMessagingService extends FirebaseMessagingService {
    static final String LEGACY_CHANNEL = "qoption_alerts";
    static final String CHANNEL = "qoption_alerts_high";
    static final String ACCOUNT = "client_uid";
    static final String INBOX = "qoption_notification_id";
    static final String TOKEN_CHANGED = "com.qoption.app.TOKEN_CHANGED";
    static final int ALERT = 1;

    static SharedPreferences settings(Context context) {
        return context.getSharedPreferences("qoption_android", Context.MODE_PRIVATE);
    }

    static String installation(Context context) {
        SharedPreferences preferences = settings(context);
        String id = preferences.getString("installation", "");
        if (id.isEmpty()) {
            id = UUID.randomUUID().toString();
            preferences.edit().putString("installation", id).apply();
        }
        return id;
    }

    static NotificationManager notificationManager(Context context) {
        return context.getSystemService(NotificationManager.class);
    }

    static void createChannel(Context context) {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager manager = notificationManager(context);
            // Android locks a channel's importance on first creation, so retire the old default-importance channel.
            manager.deleteNotificationChannel(LEGACY_CHANNEL);
            NotificationChannel channel = new NotificationChannel(
                CHANNEL, context.getString(R.string.alerts_channel), NotificationManager.IMPORTANCE_HIGH);
            channel.enableVibration(true);
            channel.enableLights(true);
            channel.setShowBadge(true);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
            manager.createNotificationChannel(channel);
        }
    }

    static boolean canNotify(Context context) {
        NotificationManager manager = notificationManager(context);
        if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) return false;
        if (!manager.areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel channel = manager.getNotificationChannel(CHANNEL);
            return channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
        }
        return true;
    }

    @Override
    public void onNewToken(String token) {
        sendBroadcast(new Intent(TOKEN_CHANGED).setPackage(getPackageName()));
    }

    @Override
    public void onMessageReceived(RemoteMessage message) {
        Map<String, String> data = message.getData();
        String uid = data.get("uid");
        String id = data.get("id");
        if (uid == null || !uid.equals(settings(this).getString(ACCOUNT, "")) || id == null
                || !id.matches("[A-Za-z0-9_-]{1,128}")) return;

        if ("cancel".equals(data.get("action"))) {
            notificationManager(this).cancel(id, ALERT);
            return;
        }

        createChannel(this);
        if (!canNotify(this)) return;

        String title = data.getOrDefault("title", getString(R.string.app_name));
        String body = data.getOrDefault("body", "You have a new notification.");
        Intent open = new Intent(this, MainActivity.class)
            .setAction("com.qoption.app.OPEN_NOTIFICATION." + id)
            .putExtra(INBOX, id)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent tap = PendingIntent.getActivity(this, id.hashCode(), open,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification publicVersion = builder()
            .setSmallIcon(R.drawable.ic_qoption_status)
            .setContentTitle(getString(R.string.app_name))
            .setContentText("You have a new notification.")
            .build();
        Notification alert = builder()
            .setSmallIcon(R.drawable.ic_qoption_status)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(new Notification.BigTextStyle().bigText(body))
            .setCategory(Notification.CATEGORY_MESSAGE)
            .setContentIntent(tap)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion)
            .setAutoCancel(true)
            .build();
        if (uid.equals(settings(this).getString(ACCOUNT, ""))) notificationManager(this).notify(id, ALERT, alert);
    }

    @SuppressWarnings("deprecation")
    private Notification.Builder builder() {
        if (Build.VERSION.SDK_INT >= 26) return new Notification.Builder(this, CHANNEL);
        return new Notification.Builder(this).setPriority(Notification.PRIORITY_HIGH).setDefaults(Notification.DEFAULT_ALL);
    }
}
