package com.deepseek.ide.mobile;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Date;
import java.util.List;
import java.util.Locale;

/**
 * App-private project workspace: safe relative paths, tree listing, read/write,
 * apply-with-backups and delete-with-backup. All files live under
 * filesDir/workspace; backups under filesDir/backups/<timestamp>/.
 */
final class Workspace {
    private static final int MAX_READ_BYTES = 1_500_000;
    private static final long MAX_WRITE_BYTES = 8L * 1024 * 1024;
    private static final int KEEP_BACKUPS = 20;

    private final Context context;
    private final File root;
    private final File backupsRoot;

    Workspace(Context ctx) {
        this.context = ctx.getApplicationContext();
        this.root = new File(this.context.getFilesDir(), "workspace");
        this.backupsRoot = new File(this.context.getFilesDir(), "backups");
        if (!root.exists()) root.mkdirs();
        seedIfFirstRun();
    }

    private void seedIfFirstRun() {
        SharedPreferences prefs = context.getSharedPreferences("deepseek_ide", Context.MODE_PRIVATE);
        if (prefs.getBoolean("seeded", false)) return;
        try {
            if (listFilesRecursive(root).isEmpty()) {
                writeRaw("README.md",
                        "# My Mobile Project\n\n"
                        + "This project lives inside DeepSeek IDE on this phone.\n\n"
                        + "- Open **Chat**, describe what you want, and DeepSeek replies.\n"
                        + "- Proposed file changes appear in **Changes** for review.\n"
                        + "- Tap **Apply** to write them here. Old versions are backed up on the device.\n\n"
                        + "You can also create, edit and delete files directly in the **Files** and **Editor** tabs.\n");
                writeRaw("src/hello.js",
                        "export function greet(name) {\n"
                        + "  return `Hello, ${name}!`;\n"
                        + "}\n\n"
                        + "console.log(greet('world'));\n");
            }
            prefs.edit().putBoolean("seeded", true).apply();
        } catch (Exception ignored) { /* seeding is best effort */ }
    }

    /* ------------------------------ paths ------------------------------ */

    /** Normalise a project-relative path; returns null when unsafe/invalid. */
    static String normalizeRel(String raw) {
        if (raw == null) return null;
        String s = raw.trim().replace('\\', '/');
        if (s.isEmpty() || s.length() > 400) return null;
        if (s.matches("^[A-Za-z]:.*")) return null;
        if (s.startsWith("/")) s = s.replaceFirst("^/+", "");
        List<String> parts = new ArrayList<>();
        for (String part : s.split("/")) {
            if (part.isEmpty() || part.equals(".")) continue;
            if (part.equals("..")) return null;
            if (part.indexOf('\0') >= 0) return null;
            parts.add(part);
        }
        if (parts.isEmpty()) return null;
        return String.join("/", parts);
    }

    private File resolve(String relRaw) throws IOException {
        String rel = normalizeRel(relRaw);
        if (rel == null) throw new IOException("Invalid file path");
        File f = new File(root, rel);
        String rootCanon = root.getCanonicalPath();
        String fCanon = f.getCanonicalPath();
        if (!(fCanon.equals(rootCanon) || fCanon.startsWith(rootCanon + File.separator))) {
            throw new IOException("Path is outside the project");
        }
        return f;
    }

    /* ------------------------------ tree ------------------------------ */

    JSONArray tree() {
        try {
            return listDir(root, "");
        } catch (Exception e) {
            return new JSONArray();
        }
    }

    private JSONArray listDir(File dir, String prefix) throws JSONException {
        JSONArray arr = new JSONArray();
        File[] files = dir.listFiles();
        if (files == null) return arr;
        List<File> list = new ArrayList<>(Arrays.asList(files));
        Collections.sort(list, (a, b) -> {
            boolean ad = a.isDirectory();
            boolean bd = b.isDirectory();
            if (ad != bd) return ad ? -1 : 1;
            return a.getName().compareToIgnoreCase(b.getName());
        });
        for (File f : list) {
            String name = f.getName();
            if (name.startsWith(".")) continue;
            String rel = prefix.isEmpty() ? name : prefix + "/" + name;
            JSONObject node = new JSONObject();
            node.put("name", name);
            node.put("path", rel);
            if (f.isDirectory()) {
                if (name.equals("node_modules") || name.equals("build") || name.equals("dist")) continue;
                node.put("type", "dir");
                node.put("children", listDir(f, rel));
            } else {
                node.put("type", "file");
            }
            arr.put(node);
        }
        return arr;
    }

    private List<File> listFilesRecursive(File dir) {
        List<File> out = new ArrayList<>();
        File[] files = dir.listFiles();
        if (files == null) return out;
        for (File f : files) {
            if (f.getName().startsWith(".")) continue;
            if (f.isDirectory()) out.addAll(listFilesRecursive(f));
            else out.add(f);
        }
        return out;
    }

    /* ------------------------------ read / write ------------------------------ */

    synchronized JSONObject read(String relRaw) {
        JSONObject out = new JSONObject();
        try {
            String rel = normalizeRel(relRaw);
            if (rel == null) throw new IOException("Invalid file path");
            File f = resolve(rel);
            if (!f.exists() || !f.isFile()) throw new IOException("File not found");
            if (f.length() > MAX_READ_BYTES) throw new IOException("File is too large to open in the editor (max 1.5 MB)");
            String content = readText(f);
            out.put("ok", true);
            out.put("path", rel);
            out.put("content", content);
            out.put("exists", true);
        } catch (Exception e) {
            try { out.put("ok", false).put("error", message(e)); } catch (JSONException ignored) { }
        }
        return out;
    }

    /** Direct editor save (no backup). */
    synchronized JSONObject write(String relRaw, String content) {
        JSONObject out = new JSONObject();
        try {
            String rel = normalizeRel(relRaw);
            if (rel == null) throw new IOException("Invalid file path");
            if (content == null) throw new IOException("Missing file content");
            byte[] bytes = content.getBytes(StandardCharsets.UTF_8);
            if (bytes.length > MAX_WRITE_BYTES) throw new IOException("File is too large (max 8 MB)");
            File f = resolve(rel);
            if (f.isDirectory()) throw new IOException("A folder with that name already exists");
            File parent = f.getParentFile();
            if (parent != null && !parent.exists() && !parent.mkdirs()) throw new IOException("Could not create folder");
            boolean existed = f.exists();
            writeBytes(f, bytes);
            out.put("ok", true);
            out.put("path", rel);
            out.put("created", !existed);
            out.put("bytes", bytes.length);
        } catch (Exception e) {
            try { out.put("ok", false).put("error", message(e)); } catch (JSONException ignored) { }
        }
        return out;
    }

    /* ------------------------------ apply / delete ------------------------------ */

    /** Apply reviewed edits, backing up every overwritten file first. */
    synchronized JSONObject apply(String editsJson) {
        JSONObject out = new JSONObject();
        try {
            JSONArray arr = new JSONArray(editsJson == null ? "[]" : editsJson);
            if (arr.length() == 0) throw new IOException("No changes to apply");
            List<String> paths = new ArrayList<>();
            List<String> contents = new ArrayList<>();
            for (int i = 0; i < arr.length(); i++) {
                JSONObject e = arr.getJSONObject(i);
                String rawPath = e.has("path") && !e.isNull("path") ? e.optString("path", "") : "";
                String rel = normalizeRel(rawPath);
                if (rel == null) throw new IOException("Invalid file path in changes");
                if (!e.has("content") || e.isNull("content")) throw new IOException("Missing content for " + rel);
                String content = e.optString("content", "");
                if (content.getBytes(StandardCharsets.UTF_8).length > MAX_WRITE_BYTES) {
                    throw new IOException("File is too large: " + rel + " (max 8 MB)");
                }
                File f = resolve(rel);
                if (f.isDirectory()) throw new IOException("Cannot overwrite folder: " + rel);
                paths.add(rel);
                contents.add(content);
            }

            File backupDir = null;
            String stamp = new SimpleDateFormat("yyyyMMdd-HHmmss-SSS", Locale.US).format(new Date());
            JSONArray applied = new JSONArray();
            for (int i = 0; i < paths.size(); i++) {
                String rel = paths.get(i);
                File f = resolve(rel);
                boolean existed = f.exists() && f.isFile();
                if (existed) {
                    if (backupDir == null) {
                        backupDir = new File(backupsRoot, stamp);
                        if (!backupDir.mkdirs()) throw new IOException("Could not create backup folder");
                    }
                    File bak = new File(backupDir, rel);
                    File bakParent = bak.getParentFile();
                    if (bakParent != null && !bakParent.exists() && !bakParent.mkdirs()) {
                        throw new IOException("Could not create backup folder");
                    }
                    copyFile(f, bak);
                }
                File parent = f.getParentFile();
                if (parent != null && !parent.exists() && !parent.mkdirs()) throw new IOException("Could not create folder");
                writeBytes(f, contents.get(i).getBytes(StandardCharsets.UTF_8));
                JSONObject a = new JSONObject();
                a.put("path", rel);
                a.put("created", !existed);
                applied.put(a);
            }
            out.put("ok", true);
            out.put("applied", applied);
            if (backupDir != null) out.put("backupsDir", "backups/" + stamp);
            pruneBackups();
        } catch (Exception e) {
            try { out.put("ok", false).put("error", message(e)); } catch (JSONException ignored) { }
        }
        return out;
    }

    synchronized JSONObject delete(String relRaw) {
        JSONObject out = new JSONObject();
        try {
            String rel = normalizeRel(relRaw);
            if (rel == null) throw new IOException("Invalid file path");
            File f = resolve(rel);
            if (!f.exists()) throw new IOException("File not found");
            String stamp = new SimpleDateFormat("yyyyMMdd-HHmmss-SSS", Locale.US).format(new Date());
            File backupDir = new File(backupsRoot, stamp);
            int[] count = {0};
            deleteWithBackup(f, root, backupDir, count);
            out.put("ok", true);
            out.put("deleted", rel);
            if (count[0] > 0) out.put("backupsDir", "backups/" + stamp);
            pruneBackups();
        } catch (Exception e) {
            try { out.put("ok", false).put("error", message(e)); } catch (JSONException ignored) { }
        }
        return out;
    }

    private void deleteWithBackup(File f, File base, File backupDir, int[] count) throws IOException {
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteWithBackup(k, base, backupDir, count);
        } else {
            Path rel = base.toPath().relativize(f.toPath());
            File bak = new File(backupDir, rel.toString().replace(File.separatorChar, '/'));
            File bp = bak.getParentFile();
            if (bp != null && !bp.exists() && !bp.mkdirs()) throw new IOException("Could not create backup folder");
            copyFile(f, bak);
            count[0]++;
        }
        if (!f.delete()) throw new IOException("Could not delete " + f.getName());
    }

    private void pruneBackups() {
        File[] dirs = backupsRoot.listFiles(File::isDirectory);
        if (dirs == null || dirs.length <= KEEP_BACKUPS) return;
        Arrays.sort(dirs, (a, b) -> b.getName().compareTo(a.getName()));
        for (int i = KEEP_BACKUPS; i < dirs.length; i++) deleteRecursive(dirs[i]);
    }

    private static void deleteRecursive(File f) {
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteRecursive(k);
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    /* ------------------------------ io helpers ------------------------------ */

    private void writeRaw(String rel, String content) throws IOException {
        File f = new File(root, rel);
        File parent = f.getParentFile();
        if (parent != null && !parent.exists()) parent.mkdirs();
        writeBytes(f, content.getBytes(StandardCharsets.UTF_8));
    }

    private static void writeBytes(File f, byte[] bytes) throws IOException {
        try (FileOutputStream fos = new FileOutputStream(f, false)) {
            fos.write(bytes);
            fos.flush();
        }
    }

    private static String readText(File f) throws IOException {
        try (FileInputStream fis = new FileInputStream(f)) {
            String s = new String(readAllBytes(fis), StandardCharsets.UTF_8);
            if (!s.isEmpty() && s.charAt(0) == '\uFEFF') s = s.substring(1);
            return s;
        }
    }

    private static byte[] readAllBytes(InputStream is) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        int total = 0;
        while ((n = is.read(buf)) != -1) {
            total += n;
            if (total > MAX_WRITE_BYTES + 16) throw new IOException("File is too large");
            bos.write(buf, 0, n);
        }
        return bos.toByteArray();
    }

    private static void copyFile(File src, File dst) throws IOException {
        try (FileInputStream in = new FileInputStream(src); FileOutputStream out = new FileOutputStream(dst, false)) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
        }
    }

    private static String message(Exception e) {
        String m = e.getMessage();
        return (m == null || m.trim().isEmpty()) ? e.toString() : m;
    }
}
