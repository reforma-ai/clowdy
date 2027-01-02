package app.clowdy.mobile;

import org.junit.Test;
import static org.junit.Assert.*;

public class SpaceNotificationIconsTest {
    @Test public void buildsStableSha256CacheFileNames() {
        String key = SpaceNotificationIcons.cacheKey("m1", "prj_1");
        assertEquals("m1\0prj_1", key);
        assertEquals("\0prj_1", SpaceNotificationIcons.cacheKey(null, "prj_1"));

        String fileName = SpaceNotificationIcons.cacheFileName(key);
        assertTrue(fileName.endsWith(".png"));
        assertEquals(68, fileName.length());
        assertEquals(fileName, SpaceNotificationIcons.cacheFileName("m1\0prj_1"));
        assertNotEquals(fileName, SpaceNotificationIcons.cacheFileName("m2\0prj_1"));
    }

    @Test public void matchesProjectIconHueHashAndInitial() {
        // Matches JS: let h = 0; for (const c of "Reforma") h = (Math.imul(h, 31) + c.codePointAt(0)) >>> 0; h % 360
        assertEquals(SpaceNotificationIcons.spaceHue("Reforma"), SpaceNotificationIcons.spaceHue("  Reforma  "));
        assertTrue(SpaceNotificationIcons.spaceHue("Reforma") >= 0);
        assertTrue(SpaceNotificationIcons.spaceHue("Reforma") < 360);
        assertEquals(0, SpaceNotificationIcons.spaceHue(""));
        assertEquals(0, SpaceNotificationIcons.spaceHue(null));

        assertEquals("C", SpaceNotificationIcons.spaceInitial("  clowdy "));
        assertEquals("?", SpaceNotificationIcons.spaceInitial("   "));
        assertEquals("?", SpaceNotificationIcons.spaceInitial(null));
        assertEquals("\uD83D\uDE80", SpaceNotificationIcons.spaceInitial("\uD83D\uDE80 rocket"));
    }

    @Test public void validatesPngSignatureAndSizeBounds() {
        byte[] valid = new byte[] {(byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00};
        byte[] invalid = new byte[] {0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x00};
        assertTrue(SpaceNotificationIcons.isValidPng(valid));
        assertFalse(SpaceNotificationIcons.isValidPng(invalid));
        assertFalse(SpaceNotificationIcons.isValidPng(new byte[4]));
        assertFalse(SpaceNotificationIcons.isValidPng(null));
    }

    @Test public void convertsHslToOpaqueArgb() {
        int red = SpaceNotificationIcons.hslToArgb(0, 1.0f, 0.5f);
        assertEquals(0xFFFF0000, red);
        int green = SpaceNotificationIcons.hslToArgb(120, 1.0f, 0.5f);
        assertEquals(0xFF00FF00, green);
        int blue = SpaceNotificationIcons.hslToArgb(240, 1.0f, 0.5f);
        assertEquals(0xFF0000FF, blue);
    }

    @Test public void placesStatusDotInsideUpperRightOfCircularAvatar() {
        float center = SpaceNotificationIcons.ICON_SIZE / 2f;
        float dx = SpaceNotificationIcons.STATUS_DOT_CENTER_X - center;
        float dy = SpaceNotificationIcons.STATUS_DOT_CENTER_Y - center;
        double distanceFromCenter = Math.hypot(dx, dy);

        // Upper-right quadrant keeps the status dot clear of Android's bottom-right app icon badge.
        assertTrue(dx > 0f);
        assertTrue(dy < 0f);
        // Entire dot stays inside the inscribed circular avatar mask with margin.
        assertTrue(distanceFromCenter + SpaceNotificationIcons.STATUS_DOT_RADIUS <= center - 2f);
        assertTrue(SpaceNotificationIcons.STATUS_DOT_HALO_RADIUS > SpaceNotificationIcons.STATUS_DOT_RADIUS);
    }
}
