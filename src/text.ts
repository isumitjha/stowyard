// Helpers for text that other people control: descriptions, names, imported data.

const HTML_ESCAPES: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
};

/** Safe in HTML text and in quoted attributes. */
export function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] as string);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// Bidirectional overrides can make text read differently from what it says.
const BIDI = /[‪-‮⁦-⁩]/g;

/** Text for a multi-line field: no control characters except newlines and tabs, LF endings. */
export function cleanText(text: string, max: number): string {
    return text.replace(/\r\n?/g, "\n").replace(CONTROL, "").replace(BIDI, "").trim().slice(0, max);
}

/** Text for a one-line field: whitespace runs (including newlines) become one space. */
export function cleanLine(text: string, max: number): string {
    return cleanText(text.replace(/\s+/g, " "), max);
}

/** "1.4 GB" for a byte count. */
export function formatBytes(bytes: number): string {
    const units = ["bytes", "KB", "MB", "GB", "TB"];
    let n = bytes;
    let i = 0;
    while (n >= 1000 && i < units.length - 1) {
        n /= 1000;
        i++;
    }
    return i === 0 ? `${n} bytes` : `${n.toFixed(n >= 100 ? 0 : 1)} ${units[i]}`;
}
