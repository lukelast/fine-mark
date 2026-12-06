// The small pieces of HTML that the report and the page that explains the test both write.

export const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** The start of a line that is one item of a Markdown list. */
export const BULLET = /^\s*[-*]\s+/;

/** Light Markdown inside a line, as HTML: **bold** and `code`. */
export const inline = (text) =>
  escapeHtml(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');

/** A path of the website, written with slashes, as an address. */
export const urlPath = (file) => file.split('/').map(encodeURIComponent).join('/');
