/**
 * Returns true if a keyboard event target is an editable form control
 * (input, textarea, select, or contenteditable element).
 */
export function isEditableKeyboardTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") {
    return false;
  }
  const el = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
    getAttribute?: (name: string) => string | null;
  };
  if (el.isContentEditable === true) {
    return true;
  }
  const ceAttr =
    typeof el.getAttribute === "function"
      ? el.getAttribute("contenteditable")
      : null;
  if (ceAttr === "" || ceAttr === "true" || ceAttr === "plaintext-only") {
    return true;
  }
  if (typeof el.tagName === "string") {
    const tag = el.tagName.toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      return true;
    }
  }
  return false;
}
