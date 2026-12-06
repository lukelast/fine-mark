// What one tool call of a call record is, in the few words the report shows in place of its code, and
// the lines of the record's text that record.mjs and audit.mjs both write.
// record.mjs and audit.mjs use it to say which calls the auditor must describe; the report uses all of it.
// Every function takes a call as record.mjs writes it: { tool, input, ran, waitedFor, result, pictures }.

/** A harness lets the model label a call for the person who watches. A label is words about the call, and is not run. */
const LABELS = new Set(['description', 'toolSummary']);

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'write_file', 'edit_file', 'apply_patch']);
const READ_TOOLS = new Set(['Read', 'read_file', 'view_file']);
// The actions a harness logs apart from a call's input that are not commands: a view, and a change to a file.
const VIEW = /^view image (.+)$/;
const FILE_ACTION = /^(add|update|delete|move) file (.+)$/;
const FILE_VERBS = { add: 'Added', update: 'Changed', delete: 'Deleted', move: 'Moved' };

const fields = (call) => (call.input && typeof call.input === 'object' ? call.input : {});
const baseName = (file) => String(file).replace(/\\/g, '/').replace(/[`'")\s]+$/, '').split('/').at(-1);
const lineCount = (text) => String(text).replace(/\r/g, '').replace(/\n+$/, '').split('\n').length;

// Each harness names the same field of a tool's input its own way.
/** The file a file tool reads or writes. */
export const fileOf = (call) => fields(call).file_path ?? fields(call).Path ?? fields(call).path ?? fields(call).AbsolutePath;
/** The command line of a shell tool. */
export const commandOf = (call) => fields(call).command ?? fields(call).CommandLine ?? fields(call).cmd;
/** The text a file tool writes. */
export const contentOf = (call) => fields(call).content ?? fields(call).Content;

/** The contestant's own label for the call, or null when the log holds none. */
export function labelOf(call) {
  for (const key of LABELS) if (typeof fields(call)[key] === 'string' && fields(call)[key].trim()) return fields(call)[key].trim();
  return null;
}

/**
 * Every string a call's input holds, in order. With `labels: false` the call's label is left out: it
 * is words about the call and no part of what the call did.
 */
export function inputStrings(input, { labels = true } = {}) {
  const walk = (value, top) => (typeof value === 'string' ? [value]
    : Array.isArray(value) ? value.flatMap((inner) => walk(inner))
    : value && typeof value === 'object' ? Object.entries(value).flatMap(([key, inner]) => (top && !labels && LABELS.has(key) ? [] : walk(inner)))
    : []);
  return walk(input, true);
}

/** The commands a call ran: the actions the harness logged, without the views and the file changes, or the command line of a shell tool. */
function commandsOf(call) {
  const ran = (call.ran ?? []).filter((line) => !VIEW.test(line) && !FILE_ACTION.test(line));
  if (ran.length) return ran;
  const command = commandOf(call);
  return typeof command === 'string' && command.trim() ? [command] : [];
}

/**
 * A call that ran a command and that the contestant gave no label. A script cannot say what such a
 * command did, so the auditor writes one line for it: see `lines` in AUDITOR.md.
 */
export const needsLine = (call) => commandsOf(call).length > 0 && labelOf(call) === null;

/** A Codex program that starts nothing and only reads what a command it left running has printed since. */
const readsRunning = (call) => typeof call.input === 'string' && /write_stdin/.test(call.input) && !(call.ran ?? []).length;

/**
 * The kinds of thing a call did, in the order the report shows them: 'read' a file, 'wrote' a file,
 * 'ran' a command, 'waited' for an earlier call, 'looked' at a picture. One call can be of several
 * kinds: a program that renders the drawing and returns the picture ran and looked. A call that is
 * none of these is 'other'.
 */
export function kindsOf(call) {
  const pictures = (call.pictures ?? []).length > 0;
  const kinds = [
    READ_TOOLS.has(call.tool) && !pictures && 'read',
    (WRITE_TOOLS.has(call.tool) || (call.ran ?? []).some((line) => FILE_ACTION.test(line))) && 'wrote',
    commandsOf(call).length > 0 && 'ran',
    (call.waitedFor?.length > 0 || readsRunning(call)) && 'waited',
    pictures && 'looked',
  ].filter(Boolean);
  return kinds.length ? kinds : ['other'];
}

// --- the programs a command starts ---

const PROGRAMS = { python: 'Python', python3: 'Python', py: 'Python', node: 'Node', inkscape: 'Inkscape', resvg: 'resvg', 'rsvg-convert': 'rsvg-convert', magick: 'ImageMagick', convert: 'ImageMagick', msedge: 'Edge', chrome: 'Chrome', chromium: 'Chrome', firefox: 'Firefox', potrace: 'potrace', vtracer: 'vtracer', autotrace: 'autotrace', ffmpeg: 'ffmpeg', git: 'git', curl: 'curl' };
const programName = (word) => {
  const name = baseName(word).toLowerCase().replace(/\.exe$/, '');
  return Object.hasOwn(PROGRAMS, name) ? PROGRAMS[name] : undefined; // a word such as "constructor" is no program
};
const firstWord = (command) => /^\s*(?:&\s*)?["']?([^\s"']+)/.exec(command)?.[1] ?? 'a command';

/** The known programs that a call's commands start: the first word of each statement, and each program a Python script starts. */
export function programsOf(call) {
  const found = new Set();
  for (const command of commandsOf(call)) {
    // Text that a command feeds to a program is not a statement of its own.
    const bare = command.replace(/<<-?\s*['"]?(\w+)['"]?[\s\S]*?\n\1\b/g, ' ').replace(/@(['"])[\s\S]*?\n\1@/g, ' ');
    for (const statement of bare.split(/&&|\|\||;|\||\n/)) {
      const word = /^\s*(?:&\s*)?(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(statement);
      const name = word && programName(word[1] ?? word[2] ?? word[3]);
      if (name) found.add(name);
    }
    for (const [, word] of command.matchAll(/subprocess\.(?:run|Popen|check_output|check_call|call)\(\s*\[\s*["']([^"']+)["']/g)) if (programName(word)) found.add(programName(word));
  }
  return [...found];
}

// --- one line for a call ---

// `python -c "..."` and nothing after it.
const ONE_LINE_OF_PYTHON = /^\s*python3?\s+-c\s+(?:"[^"]*"|'[^']*')\s*$/;

/** What one command line is. */
function commandLine(command) {
  const lines = lineCount(command);
  if (/^@['"]\r?\n[\s\S]*\n['"]@\s*\|\s*python/.test(command)) return { verb: 'Ran a Python program', meta: `${lines - 2} lines` };
  if (ONE_LINE_OF_PYTHON.test(command)) return { verb: 'Ran a line of Python' };
  if (lines > 3) return { verb: 'Ran a shell script', meta: `${lines} lines` };
  return { verb: 'Ran', object: programName(firstWord(command)) ?? firstWord(command) };
}

/**
 * One line for a call, made here from the tool and its input: a `verb`, the file or program it names
 * as `object`, and a size as `meta`. The report shows it when the call has no label of its own and the
 * auditor wrote no line for it.
 */
export function plainLine(call) {
  const input = fields(call);
  const file = fileOf(call);
  if (typeof file === 'string' && WRITE_TOOLS.has(call.tool)) {
    const content = contentOf(call);
    if (typeof content === 'string') return { verb: 'Wrote', object: baseName(file), meta: `${lineCount(content)} lines` };
    const changed = /\(\+(\d+)\/-(\d+) lines\)/.exec(String(call.result ?? ''));
    return { verb: 'Edited', object: baseName(file), ...(changed ? { meta: `+${changed[1]} −${changed[2]} lines` } : {}) };
  }
  if (typeof file === 'string' && READ_TOOLS.has(call.tool)) {
    if ((call.pictures ?? []).length) return { verb: 'Viewed', object: baseName(file) };
    return { verb: 'Read', object: baseName(file), ...(input.StartLine ? { meta: `lines ${input.StartLine} to ${input.EndLine}` } : {}) };
  }
  const ran = call.ran ?? [];
  const actionLine = (line) => (VIEW.test(line) ? { verb: 'Viewed', object: baseName(VIEW.exec(line)[1]) }
    : FILE_ACTION.test(line) ? { verb: FILE_VERBS[FILE_ACTION.exec(line)[1]], object: baseName(FILE_ACTION.exec(line)[2]) }
    : commandLine(line));
  if (ran.length === 1) return actionLine(ran[0]);
  if (ran.length > 1) {
    const names = ran.map((line) => (VIEW.test(line) ? `view ${baseName(VIEW.exec(line)[1])}` : programName(firstWord(line)) ?? firstWord(line)));
    return { verb: `Ran ${ran.length} actions at once`, meta: names.join(' · ') };
  }
  if (call.waitedFor?.length) return { verb: `Waited for ${call.waitedFor.map((n) => `#${n}`).join(', ')}` };
  if (commandsOf(call).length) return commandLine(commandsOf(call)[0]);
  if (readsRunning(call)) return { verb: 'Read the output of a command that was still running' };
  return { verb: 'Called', object: call.tool };
}

/** How a call's result says it went wrong, or null: the exit code of its command, or the harness's word that it failed. */
export function errorOf(call) {
  const result = String(call.result ?? '');
  const code = /(?:Command exited with code|^Exit code:?|"exit_code":|exited with status)\s*(-?[1-9]\d*)/m.exec(result)?.[1];
  if (code) return `exit code ${code}`;
  return /^\[the call (?:failed|ended [a-z_ ]+)\]|^Script failed/m.test(result) ? 'failed' : null;
}

/** Whether the call's own text names a file: its input without the label, and the actions it ran. */
export function names(call, fileName) {
  return [...inputStrings(call.input, { labels: false }), ...(call.ran ?? [])].join('\n').toLowerCase().includes(fileName.toLowerCase());
}

// --- the call record as text ---

export const indent = (text) => String(text).replace(/\r/g, '').split('\n').map((line) => `  ${line}`).join('\n');

/** "call 4", "calls 4 and 7", "calls 4, 7 and 9". */
export const callList = (numbers) => (numbers.length === 1 ? `call ${numbers[0]}` : `calls ${numbers.slice(0, -1).join(', ')} and ${numbers.at(-1)}`);

/** The lines that the record's text shows under a call's input, however much of the result `result` lets through. */
export function linesUnder(call, ran, result) {
  return [
    ...call.ran.map(ran),
    // A call that ran no action of its own.
    ...(call.waitedFor ? [`ran: nothing new. It waited for what ${call.waitedFor.length ? callList(call.waitedFor) : 'an earlier call'} started${call.waitedFor.length ? '' : '; the log does not say which call'}.`] : []),
    call.result === null ? 'result: none logged' : result(call),
    ...call.pictures.map((picture) => {
      const of = picture.oneOf ? `one of the ${picture.oneOf.length} files this call viewed together; the log does not give their order` : picture.of;
      return `picture: ${picture.file ?? 'not kept by this harness'}, showing ${picture.shows}${of ? ` (${of})` : ''}`;
    }),
    ...call.marks.map((mark) => `!! ${mark.kind}: ${mark.text}`),
  ];
}

/** A worksheet's "7", "2-6" or "7, 9" as call numbers, or null when it is none of those. */
export function numbersOf(calls) {
  if (typeof calls !== 'string' && !Number.isInteger(calls)) return null;
  const numbers = [];
  for (const part of String(calls).split(',')) {
    const match = /^\s*(\d+)(?:\s*[-–]\s*(\d+))?\s*$/.exec(part);
    if (!match) return null;
    const from = Number(match[1]);
    const to = Number(match[2] ?? match[1]);
    if (to < from) return null;
    for (let n = from; n <= to; n++) numbers.push(n);
  }
  return numbers;
}
