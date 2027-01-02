package app.clowdy.mobile;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.PorterDuff;
import android.graphics.PorterDuffXfermode;
import android.graphics.Rect;
import android.graphics.Typeface;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;

/** Local disk cache and circular avatar fallback for Space notification icons. */
public final class SpaceNotificationIcons {
    static final int ICON_SIZE = 128;
    /** Top-right status indicator geometry on the 128x128 circular avatar (clear of Android's bottom-right app badge). */
    static final float STATUS_DOT_CENTER_X = 95f;
    static final float STATUS_DOT_CENTER_Y = 33f;
    static final float STATUS_DOT_RADIUS = 16f;
    static final float STATUS_DOT_HALO_RADIUS = 21f;
    static final int MAX_PNG_BYTES = 180 * 1024;
    static final int MAX_KEYS_PER_CALL = 50;
    private static final int MAX_CACHED_FILES = 500;
    private static final int GLYPH_COLOR = 0xFF26212A;
    private static final byte[] PNG_SIGNATURE = new byte[] {
        (byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A
    };

    private SpaceNotificationIcons() {}

    /** Matches `spaceIconCacheKey` in `apps/mobile/src/native/spaceIconCache.ts`. */
    public static String cacheKey(String machineId, String projectId) {
        return (machineId == null ? "" : machineId) + "\0" + (projectId == null ? "" : projectId);
    }

    static String sha256Hex(String value) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                .digest((value == null ? "" : value).getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(digest.length * 2);
            for (byte b : digest) {
                hex.append(Character.forDigit((b >>> 4) & 0xF, 16));
                hex.append(Character.forDigit(b & 0xF, 16));
            }
            return hex.toString();
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException("SHA-256 unavailable", error);
        }
    }

    public static String cacheFileName(String key) {
        return sha256Hex(key) + ".png";
    }

    /** Matches `ProjectIcon.tsx` hue hashing bit-for-bit across Unicode code points. */
    public static int spaceHue(String spaceName) {
        String trimmed = spaceName == null ? "" : spaceName.trim();
        int hash = 0;
        for (int i = 0; i < trimmed.length(); ) {
            int cp = trimmed.codePointAt(i);
            hash = hash * 31 + cp;
            i += Character.charCount(cp);
        }
        return (int) (Integer.toUnsignedLong(hash) % 360L);
    }

    public static String spaceInitial(String spaceName) {
        String trimmed = spaceName == null ? "" : spaceName.trim();
        if (trimmed.isEmpty()) return "?";
        int cp = trimmed.codePointAt(0);
        return trimmed.substring(0, Character.charCount(cp)).toUpperCase(Locale.getDefault());
    }

    /** Pure-JVM HSL to opaque ARGB matching CSS `hsl(hue saturation% lightness%)`. */
    public static int hslToArgb(int hueDegrees, float saturation, float lightness) {
        float h = ((hueDegrees % 360) + 360) % 360;
        float c = (1f - Math.abs(2f * lightness - 1f)) * saturation;
        float x = c * (1f - Math.abs((h / 60f) % 2f - 1f));
        float m = lightness - c / 2f;
        float r;
        float g;
        float b;
        if (h < 60f) {
            r = c; g = x; b = 0f;
        } else if (h < 120f) {
            r = x; g = c; b = 0f;
        } else if (h < 180f) {
            r = 0f; g = c; b = x;
        } else if (h < 240f) {
            r = 0f; g = x; b = c;
        } else if (h < 300f) {
            r = x; g = 0f; b = c;
        } else {
            r = c; g = 0f; b = x;
        }
        int ri = clampChannel(Math.round((r + m) * 255f));
        int gi = clampChannel(Math.round((g + m) * 255f));
        int bi = clampChannel(Math.round((b + m) * 255f));
        return 0xFF000000 | (ri << 16) | (gi << 8) | bi;
    }

    private static int clampChannel(int value) {
        return Math.max(0, Math.min(255, value));
    }

    public static boolean isValidPng(byte[] bytes) {
        if (bytes == null || bytes.length < PNG_SIGNATURE.length || bytes.length > MAX_PNG_BYTES) return false;
        for (int i = 0; i < PNG_SIGNATURE.length; i++) {
            if (bytes[i] != PNG_SIGNATURE[i]) return false;
        }
        return true;
    }

    private static File cacheDir(Context context) {
        return new File(context.getFilesDir(), "space-icons");
    }

    public static synchronized void save(Context context, List<String> keys, byte[] pngBytes) throws IOException {
        if (keys == null || keys.isEmpty() || !isValidPng(pngBytes)) return;
        File dir = cacheDir(context);
        if (!dir.exists() && !dir.mkdirs()) throw new IOException("Could not create space icon cache directory");
        int limit = Math.min(keys.size(), MAX_KEYS_PER_CALL);
        for (int i = 0; i < limit; i++) {
            String key = keys.get(i);
            if (key == null || key.isEmpty() || key.length() > 512) continue;
            File target = new File(dir, cacheFileName(key));
            File temp = new File(dir, target.getName() + ".tmp");
            try (FileOutputStream out = new FileOutputStream(temp)) {
                out.write(pngBytes);
                out.getFD().sync();
            } catch (IOException error) {
                temp.delete();
                throw error;
            }
            if (!temp.renameTo(target)) {
                temp.delete();
                try (FileOutputStream out = new FileOutputStream(target)) {
                    out.write(pngBytes);
                }
            }
        }
        prune(dir);
    }

    public static synchronized void delete(Context context, List<String> keys) {
        if (keys == null || keys.isEmpty()) return;
        File dir = cacheDir(context);
        if (!dir.isDirectory()) return;
        int limit = Math.min(keys.size(), MAX_KEYS_PER_CALL);
        for (int i = 0; i < limit; i++) {
            String key = keys.get(i);
            if (key == null || key.isEmpty() || key.length() > 512) continue;
            new File(dir, cacheFileName(key)).delete();
        }
    }

    private static void prune(File dir) {
        File[] files = dir.listFiles((d, name) -> name.endsWith(".png"));
        if (files == null || files.length <= MAX_CACHED_FILES) return;
        Arrays.sort(files, Comparator.comparingLong(File::lastModified));
        int excess = files.length - MAX_CACHED_FILES;
        for (int i = 0; i < excess; i++) {
            files[i].delete();
        }
    }

    /** Loads the cached Space PNG for `(machineId, projectId)` or renders the deterministic initial circle. */
    public static Bitmap loadOrFallback(Context context, String machineId, String projectId, String spaceName) {
        Bitmap cached = loadCached(context, machineId, projectId);
        if (cached != null) return cached;
        return drawInitialFallback(spaceName);
    }

    /**
     * Composites a crisp colored status dot onto the upper-right of a circular Space avatar with a transparent cutout
     * halo so the dot remains distinct on both light and dark notification cards and clear of Android's bottom-right app badge.
     */
    public static Bitmap withStatusDot(Bitmap base, int dotColor) {
        if (base == null) return null;
        Bitmap output = Bitmap.createBitmap(ICON_SIZE, ICON_SIZE, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(output);
        Paint bitmapPaint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
        canvas.drawBitmap(base, null, new Rect(0, 0, ICON_SIZE, ICON_SIZE), bitmapPaint);

        Paint cutoutPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        cutoutPaint.setXfermode(new PorterDuffXfermode(PorterDuff.Mode.CLEAR));
        canvas.drawCircle(STATUS_DOT_CENTER_X, STATUS_DOT_CENTER_Y, STATUS_DOT_HALO_RADIUS, cutoutPaint);

        Paint dotPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        dotPaint.setColor(dotColor);
        canvas.drawCircle(STATUS_DOT_CENTER_X, STATUS_DOT_CENTER_Y, STATUS_DOT_RADIUS, dotPaint);
        return output;
    }

    private static synchronized Bitmap loadCached(Context context, String machineId, String projectId) {
        if (projectId == null || projectId.isEmpty()) return null;
        File dir = cacheDir(context);
        if (!dir.isDirectory()) return null;
        if (machineId != null && !machineId.isEmpty()) {
            Bitmap exact = decodeCircularFile(new File(dir, cacheFileName(cacheKey(machineId, projectId))));
            if (exact != null) return exact;
        }
        return decodeCircularFile(new File(dir, cacheFileName(cacheKey(null, projectId))));
    }

    private static Bitmap decodeCircularFile(File file) {
        if (!file.isFile() || file.length() <= 0 || file.length() > MAX_PNG_BYTES) return null;
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(file.getAbsolutePath(), bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;

        BitmapFactory.Options opts = new BitmapFactory.Options();
        int sample = 1;
        while ((bounds.outWidth / sample) > ICON_SIZE * 2 && (bounds.outHeight / sample) > ICON_SIZE * 2) {
            sample *= 2;
        }
        opts.inSampleSize = sample;
        Bitmap decoded = BitmapFactory.decodeFile(file.getAbsolutePath(), opts);
        if (decoded == null) return null;
        try {
            return circularize(decoded);
        } finally {
            if (!decoded.isRecycled()) decoded.recycle();
        }
    }

    private static Bitmap circularize(Bitmap source) {
        Bitmap output = Bitmap.createBitmap(ICON_SIZE, ICON_SIZE, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(output);
        Paint maskPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        float radius = ICON_SIZE / 2f;
        canvas.drawCircle(radius, radius, radius, maskPaint);

        Paint imagePaint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
        imagePaint.setXfermode(new PorterDuffXfermode(PorterDuff.Mode.SRC_IN));
        Rect dst = new Rect(0, 0, ICON_SIZE, ICON_SIZE);
        canvas.drawBitmap(source, null, dst, imagePaint);
        return output;
    }

    private static Bitmap drawInitialFallback(String spaceName) {
        Bitmap output = Bitmap.createBitmap(ICON_SIZE, ICON_SIZE, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(output);
        float center = ICON_SIZE / 2f;

        Paint bg = new Paint(Paint.ANTI_ALIAS_FLAG);
        bg.setColor(hslToArgb(spaceHue(spaceName), 0.52f, 0.78f));
        canvas.drawCircle(center, center, center, bg);

        Paint text = new Paint(Paint.ANTI_ALIAS_FLAG);
        text.setColor(GLYPH_COLOR);
        text.setTextSize(58f);
        text.setTypeface(Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD));
        text.setTextAlign(Paint.Align.CENTER);
        Paint.FontMetrics metrics = text.getFontMetrics();
        float baseline = center - (metrics.ascent + metrics.descent) / 2f;
        canvas.drawText(spaceInitial(spaceName), center, baseline, text);
        return output;
    }
}
