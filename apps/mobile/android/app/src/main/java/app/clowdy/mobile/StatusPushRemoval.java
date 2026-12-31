package app.clowdy.mobile;

import java.util.ArrayList;
import java.util.List;

/** The wire carries a canonical JSON array of at most one hundred generated chat IDs. */
public final class StatusPushRemoval {
    private StatusPushRemoval() {}

    public static Long revision(String value) {
        if (value == null || !value.matches("[1-9][0-9]{0,15}")) return null;
        try {
            long revision = Long.parseLong(value);
            return revision <= 9_007_199_254_740_991L ? revision : null;
        } catch (NumberFormatException invalid) {
            return null;
        }
    }

    public static List<String> chatIds(String value) {
        if (value == null || value.length() > 4096) return null;
        String json = value.trim();
        if (!json.startsWith("[") || !json.endsWith("]")) return null;
        String[] items = json.substring(1, json.length() - 1).split(",", -1);
        if (items.length > 100) return null;
        List<String> ids = new ArrayList<>();
        for (String item : items) {
            String quoted = item.trim();
            if (!quoted.matches("\"[A-Za-z0-9_-]{1,200}\"")) return null;
            ids.add(quoted.substring(1, quoted.length() - 1));
        }
        return ids;
    }
}
