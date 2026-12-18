// Diagnostics, not assertions: for each of several ways that programs save
// files, and with several delays between their steps, log what each layer of
// this library reports. Useful for learning how a platform's native watcher
// orders and batches events — in particular, whether a file renamed aside has
// already been replaced by the time we handle the rename.
//
// Runs only when `CI` is set (GitHub Actions sets it). To run locally:
//
//   CI=1 node spec/run.js spec/save-patterns-diagnostics-spec.js
//
// Output lines start with `[save-patterns]`.

const PathWatcher = require('../src/main');
const File = require('../src/file');
const fs = require('fs-plus');
const path = require('path');
const temp = require('temp');

temp.track();

const GAPS = [0, 30, 150];

// Each pattern is a list of steps. A step receives `{ dir, otherDir, target }`.
const PATTERNS = {
  'same-dir temp, rename over': [
    ({ dir }) => fs.writeFileSync(path.join(dir, '.tmp-save'), 'new'),
    ({ dir, target }) => fs.renameSync(path.join(dir, '.tmp-save'), target),
  ],
  'other-dir temp, rename over': [
    ({ otherDir }) => fs.writeFileSync(path.join(otherDir, 'tmp-save'), 'new'),
    ({ otherDir, target }) => fs.renameSync(path.join(otherDir, 'tmp-save'), target),
  ],
  'rename aside, write, delete aside': [
    ({ dir, target }) => fs.renameSync(target, path.join(dir, 'BC5_aside')),
    ({ target }) => fs.writeFileSync(target, 'new'),
    ({ dir }) => fs.unlinkSync(path.join(dir, 'BC5_aside')),
  ],
  'rename to backup~, write, keep backup': [
    ({ target }) => fs.renameSync(target, `${target}~`),
    ({ target }) => fs.writeFileSync(target, 'new'),
  ],
  'unlink, write new': [
    ({ target }) => fs.unlinkSync(target),
    ({ target }) => fs.writeFileSync(target, 'new'),
  ],
  'unlink, rename temp in': [
    ({ dir }) => fs.writeFileSync(path.join(dir, '.tmp-save'), 'new'),
    ({ target }) => fs.unlinkSync(target),
    ({ dir, target }) => fs.renameSync(path.join(dir, '.tmp-save'), target),
  ],
  'genuine rename': [
    ({ dir, target }) => fs.renameSync(target, path.join(dir, 'renamed.txt')),
  ],
};

const RUN = !!process.env.CI;

if (RUN) describe('save-pattern diagnostics', () => {
  afterEach(async () => {
    PathWatcher.closeAllWatchers();
    await wait(100);
  });

  // Creates a fresh directory with a target file in it.
  function setUp () {
    let root = fs.realpathSync(temp.mkdirSync('save-patterns'));
    let dir = path.join(root, 'watched');
    let otherDir = path.join(root, 'other');
    fs.mkdirSync(dir);
    fs.mkdirSync(otherDir);
    let target = path.join(dir, 'target.txt');
    fs.writeFileSync(target, 'old');
    return { root, dir, otherDir, target };
  }

  async function runSteps (steps, gap, ctx) {
    for (let step of steps) {
      step(ctx);
      if (gap) await wait(gap);
    }
  }

  // Pass 1: what the native watcher reports, and what `PathWatcher`
  // translates that into. In native events, `old`/`new` say whether those
  // paths existed when we handled the event, and `T` whether the target did.
  async function observeWatcher (steps, gap) {
    let ctx = setUp();
    let { root, target } = ctx;
    let t0 = null;
    let ms = () => (t0 === null ? '-' : `${Date.now() - t0}`);
    let rel = (p) => (p ? path.relative(root, p) : String(p));
    let exists = (p) => (fs.existsSync(p) ? 'Y' : 'N');

    let nativeLog = [];
    let watcherLog = [];
    let watcher = PathWatcher.watch(target, (type, p) => {
      watcherLog.push(`${type}(${rel(p)}) +${ms()}`);
    });
    let nativeSub = watcher.native.onDidChange((event) => {
      let detail = event.oldPath
        ? `${rel(event.oldPath)}→${rel(event.path)} old=${exists(event.oldPath)} new=${exists(event.path)}`
        : `${rel(event.path)}`;
      nativeLog.push(`${event.action}(${detail} T=${exists(target)}) +${ms()}`);
    });
    await wait(200);

    t0 = Date.now();
    await runSteps(steps, gap, ctx);
    await wait(500);

    nativeSub.dispose();
    watcher.close();
    return { nativeLog, watcherLog };
  }

  // Pass 2: what `File` concludes, with nothing else watching (so that, as in
  // Pulsar, `File` closing its watcher really does stop the native watcher),
  // and whether it still notices a later write to wherever it ends up.
  async function observeFile (steps, gap) {
    let ctx = setUp();
    let { root, target } = ctx;
    let t0 = null;
    let ms = () => (t0 === null ? '-' : `${Date.now() - t0}`);
    let rel = (p) => (p ? path.relative(root, p) : String(p));

    let file = new File(target);
    let fileLog = [];
    file.onDidChange(() => fileLog.push(`change +${ms()}`));
    file.onDidRename(() => fileLog.push(`rename→${rel(file.getPath())} +${ms()}`));
    file.onDidDelete(() => fileLog.push(`delete +${ms()}`));
    await wait(200);

    t0 = Date.now();
    await runSteps(steps, gap, ctx);
    await wait(600);

    let countBeforeWrite = fileLog.length;
    if (fs.existsSync(file.getPath())) {
      fs.writeFileSync(file.getPath(), 'later');
    }
    await wait(600);
    let laterSeen = fileLog.slice(countBeforeWrite).some(e => e.startsWith('change'));

    file.unsubscribeFromNativeChangeEvents();
    return {
      fileLog: fileLog.slice(0, countBeforeWrite),
      finalPath: rel(file.getPath()),
      laterSeen
    };
  }

  for (let [name, steps] of Object.entries(PATTERNS)) {
    for (let gap of GAPS) {
      it(`${name}, gap=${gap}`, async () => {
        let { nativeLog, watcherLog } = await observeWatcher(steps, gap);
        PathWatcher.closeAllWatchers();
        await wait(100);
        let { fileLog, finalPath, laterSeen } = await observeFile(steps, gap);

        console.log(
          `\n[save-patterns] ${process.platform} | ${name} | gap=${gap}\n` +
          `    native:  ${nativeLog.join(', ') || '(none)'}\n` +
          `    watcher: ${watcherLog.join(', ') || '(none)'}\n` +
          `    File:    ${fileLog.join(', ') || '(none)'}` +
          ` | final path=${finalPath} | later write seen=${laterSeen ? 'yes' : 'NO'}`
        );
      }, 15000);
    }
  }
});
