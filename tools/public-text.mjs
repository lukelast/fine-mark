// What may leave this machine. The report is public; a run's record and run.json are not. Every text
// that the report takes from them passes through here first:
//   - scrubber() takes the paths of a machine out of a text: the project folder, a home folder, the
//     user's name, the machine's name and an email address.
//   - mayHoldSecret() says whether a text looks as if it holds a key, a token or a password. The report
//     leaves such a text out whole.

import { homedir, hostname, userInfo } from 'node:os';

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// One separator of a path as a call writes it: \, \\ (inside JSON or code), / or its form in an address.
const SEP = '(?:\\\\\\\\|[\\\\/]|%5C|%2F)';

/** A folder however a call writes it: with any separator, and with its drive as C:, as C%3A or, as Git Bash and WSL name it, /c and /mnt/c. */
function folderPattern(dir) {
  const parts = dir.split(/[\\/]+/).filter(Boolean);
  const drive = /^[A-Za-z]:$/.test(parts[0]) ? parts.shift()[0] : null;
  return `${drive ? `(?:${drive}(?::|%3A)|(?:/mnt)?/${drive})` : ''}${parts.map((part) => SEP + escapeRegExp(part)).join('')}`;
}

// The home folder of any user, on this machine or on the one the test ran on. A word such as /home/
// inside a web address is no folder.
const ANY_HOME = new RegExp(`(?:file:/+)?(?:[A-Za-z](?::|%3A)${SEP}Users${SEP}|(?<![\\w.:/-])(?:/mnt)?/[A-Za-z]/Users/|(?<![\\w.:-])(?<!\\w/)/(?:home|Users)/)[^\\\\/\\s"'\`<>|:*?%]+`, 'gi');
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}/g;

/** A name of this machine wherever it stands as a word of its own, also after an escaped line break or an encoded separator. */
function namePattern(name) {
  // A short name would also match inside ordinary words.
  return name.length >= 4 ? new RegExp(`(?:(?<![A-Za-z0-9])|(?<=\\\\[nrt])|(?<=%5C|%2F))${escapeRegExp(name)}(?![A-Za-z0-9])`, 'gi') : null;
}

/**
 * Returns a function that takes the paths of a machine out of a text. `roots` are the project folder,
 * here and where the test ran. A path in the project becomes relative, and a home folder becomes ~.
 */
export function scrubber(...roots) {
  // A longer name beside the folder, such as fine-mark-old, is another folder.
  const projects = [...new Set(roots.filter(Boolean))].map((dir) => new RegExp(`(?:file:/+)?${folderPattern(dir)}(?:(${SEP})|(?![A-Za-z0-9_-]))`, 'gi'));
  const home = new RegExp(`(?:file:/+)?${folderPattern(homedir())}(?![A-Za-z0-9_-])`, 'gi');
  const user = namePattern(userInfo().username);
  const machine = namePattern(hostname());
  return (text) => {
    let out = String(text ?? '');
    // The project folder itself becomes ".", and a path under it loses the folder.
    for (const project of projects) out = out.replace(project, (match, separator) => (separator ? '' : '.'));
    out = out.replace(home, '~').replace(ANY_HOME, '~').replace(EMAIL, 'an email address');
    if (user) out = out.replace(user, 'user');
    return machine ? out.replace(machine, 'machine') : out;
  };
}

// What a key, a token or a password looks like.
const SECRET = new RegExp([
  '-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----',
  '\\b(?:sk|pk|rk)(?:-|_(?:live|test)_)[A-Za-z0-9_-]{20,}',
  '\\bgh[pousr]_[A-Za-z0-9]{30,}',
  '\\bgithub_pat_\\w{30,}',
  '\\bglpat-[A-Za-z0-9_-]{20,}',
  '\\bnpm_[A-Za-z0-9]{30,}',
  '\\bhf_[A-Za-z0-9]{30,}',
  '\\bya29\\.[A-Za-z0-9_-]{20,}',
  '\\bAKIA[0-9A-Z]{16}\\b',
  '\\bAIza[0-9A-Za-z_-]{35}',
  '\\bxox[abprs]-[A-Za-z0-9-]{10,}',
  '\\beyJ[A-Za-z0-9_-]{15,}\\.[A-Za-z0-9_-]{15,}\\.[A-Za-z0-9_-]{10,}',
  '\\bBearer\\s+[A-Za-z0-9_\\-./+=]{20,}',
  // A password inside an address: scheme://user:password@host.
  '\\b[a-z][a-z0-9+.-]*://[^\\s/:@]+:[^\\s/@]+@',
  '(?:api[_-]?key|secret|token|passw(?:or)?d|authorization)\\w*["\']?\\s*[:=]\\s*["\']?(?:Bearer\\s+)?[A-Za-z0-9_\\-./+]{20,}',
  // A password is often short.
  '(?:passw(?:or)?d|secret[_-]?(?:access[_-]?)?key)["\']?\\s*[:=]\\s*["\']?[^\\s"\'<>]{4,}',
].join('|'), 'i');

export const mayHoldSecret = (text) => SECRET.test(String(text ?? ''));
