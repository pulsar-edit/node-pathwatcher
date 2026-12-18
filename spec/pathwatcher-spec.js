const PathWatcher = require('../src/main');
const fs = require('fs-plus');
const path = require('path');
const temp = require('temp');

temp.track();

function EMPTY() {}

describe('PathWatcher', () => {
  let tempDir = temp.mkdirSync('node-pathwatcher-directory');
  let tempFile = path.join(tempDir, 'file');

  beforeEach(() => fs.writeFileSync(tempFile, ''));
  afterEach(async () => {
    PathWatcher.closeAllWatchers();
    // Allow time in between each spec so that file-watchers have a chance to
    // clean up.
    await wait(100);
  });

  describe('when a watched file is replaced via atomic save', () => {
    it('fires the callback with a change event', async () => {
      let eventType;
      let eventPath;

      PathWatcher.watch(tempFile, (type, path) => {
        eventType = type;
        eventPath = path;
      });

      await wait(20);

      let tempFileCopy = path.join(tempDir, 'file-copy');
      fs.writeFileSync(tempFileCopy, 'atomic save content');
      fs.renameSync(tempFileCopy, tempFile);

      await condition(() => !!eventType);

      expect(eventType).toBe('change');
      expect(eventPath).toBe('');
    });

    it('keeps watching the file that replaced the original', async () => {
      // An atomic save doesn't modify the watched file; it replaces it with a
      // different one. Platforms that watch the file itself (rather than its
      // parent directory) therefore have to notice this and re-attach to
      // whatever now lives at that path — otherwise the save gets reported and
      // nothing ever is again.
      let spy = jasmine.createSpy('spy');
      PathWatcher.watch(tempFile, spy);

      await wait(20);

      let tempFileCopy = path.join(tempDir, 'file-copy');
      fs.writeFileSync(tempFileCopy, 'atomic save content');
      fs.renameSync(tempFileCopy, tempFile);

      await condition(() => spy.calls.count() > 0);
      expect(spy).toHaveBeenCalledWith('change', '');

      // Let any further events from the save itself land before we reset, so
      // that a straggler can't be mistaken for the event we're about to
      // provoke.
      await wait(200);
      spy.calls.reset();

      // The real test: an ordinary write to the file that now occupies the
      // watched path must still be reported.
      fs.writeFileSync(tempFile, 'subsequent change');

      await condition(() => spy.calls.count() > 0);
      expect(spy).toHaveBeenCalledWith('change', '');
    });
  });

  describe('getWatchedPaths', () => {
    it('returns an array of all watched paths', () => {
      let realTempFilePath = fs.realpathSync(tempFile);
      let expectedWatchPath = realTempFilePath;
      if (process.platform !== 'darwin') {
        expectedWatchPath = path.dirname(realTempFilePath);
      }

      expect(PathWatcher.getWatchedPaths()).toEqual([]);

      // Watchers watch the parent directory.
      let watcher1 = PathWatcher.watch(tempFile, EMPTY);
      expect(PathWatcher.getWatchedPaths()).toEqual([expectedWatchPath]);

      // Second watcher is a sibling of the first and should be able to reuse
      // the existing watcher.
      let watcher2 = PathWatcher.watch(tempFile, EMPTY);
      expect(PathWatcher.getWatchedPaths()).toEqual([expectedWatchPath]);
      watcher1.close();

      // Native watcher won't close yet because it knows it had two listeners.
      expect(PathWatcher.getWatchedPaths()).toEqual([expectedWatchPath]);
      watcher2.close();

      expect(PathWatcher.getWatchedPaths()).toEqual([]);
    });
  });

  describe('closeAllWatchers', () => {
    it('closes all watched paths', () => {
      let realTempFilePath = fs.realpathSync(tempFile);
      let expectedWatchPath = realTempFilePath;
      if (process.platform !== 'darwin') {
        expectedWatchPath = path.dirname(realTempFilePath);
      }
      expect(PathWatcher.getWatchedPaths()).toEqual([]);
      PathWatcher.watch(tempFile, EMPTY);
      expect(PathWatcher.getWatchedPaths()).toEqual([expectedWatchPath]);
      PathWatcher.closeAllWatchers();
      expect(PathWatcher.getWatchedPaths()).toEqual([]);
    });
  });

  // The purpose of this `describe` block is to ensure that our custom FSEvent
  // implementation on macOS agrees with the built-in `efsw` implementations on
  // Windows and Linux.
  //
  // Notably: in order to behave predictably, the FSEvent watcher should not
  // trigger a watcher on `/foo/bar/baz` when `/foo/bar/baz` itself is deleted,
  // since that’s how the other watcher implementations behave.
  describe('when a watched directory is deleted', () => {
    let subDir;
    beforeEach(() => {
      subDir = path.join(tempDir, 'subdir');
      if (!fs.existsSync(subDir)) {
        fs.mkdirSync(subDir);
      }
    });

    afterEach(() => {
      if (subDir && fs.existsSync(subDir)) {
        fs.rmSync(subDir, { recursive: true });
      }
    });

    it('does not trigger the callback', async () => {
      // This test proves that `efsw` does not detect when a directory is
      // deleted if you are watching that exact path. Our custom macOS
      // implementation should behave the same way for predictability.
      let innerSpy = jasmine.createSpy('innerSpy');
      PathWatcher.watch(subDir, innerSpy);
      await wait(20);
      fs.rmSync(subDir, { recursive: true });
      await wait(200);
      expect(innerSpy).not.toHaveBeenCalled();
    });

    it('triggers a callback on the directory’s parent if the parent is being watched', async () => {
      // We can detect the directory’s deletion if we watch its parent
      // directory.
      //
      // This test proves that, but it also proves that a watcher on the
      // deleted directory is still not invoked in this scenario. This was a
      // specific scenario I tried to handle and this test proves that said
      // workaround is not present.
      let outerSpy = jasmine.createSpy('outerSpy');
      let innerSpy = jasmine.createSpy('innerSpy');
      PathWatcher.watch(tempDir, outerSpy);
      PathWatcher.watch(subDir, innerSpy);
      await wait(20);
      fs.rmSync(subDir, { recursive: true });
      await condition(() => outerSpy.calls.count() > 0);
      await wait(200);
      expect(innerSpy).not.toHaveBeenCalled();
    });
  });

  describe('when a watched path is changed', () => {
    it('fires the callback with the event type and empty path', async () => {
      let eventType;
      let eventPath;

      PathWatcher.watch(tempFile, (type, path) => {
        eventType = type;
        eventPath = path;
      });

      fs.writeFileSync(tempFile, 'changed');

      await condition(() => !!eventType);

      expect(eventType).toBe('change');
      expect(eventPath).toBe('');
    });
  });


  if (process.platform !== 'linux') {
    describe('when a watched path is renamed #darwin #win32', () => {
      it('fires the callback with the event type and new path and watches the new path', async () => {
        let eventType;
        let eventPath;

        let watcher = PathWatcher.watch(tempFile, (type, path) => {
          eventType = type;
          eventPath = path;
        });

        let tempRenamed = path.join(tempDir, 'renamed');
        fs.renameSync(tempFile, tempRenamed);

        await condition(() => !!eventType);

        expect(eventType).toBe('rename');
        expect(fs.realpathSync(eventPath)).toBe(fs.realpathSync(tempRenamed));
        expect(PathWatcher.getWatchedPaths()).toEqual([watcher.native.path]);
      });
    });

    describe('when a watched path is deleted #darwin #win32', () => {
      it('fires the callback with the event type and null path', async () => {
        let deleted = false;

        PathWatcher.watch(tempFile, (type, path) => {
          if (type === 'delete' && path === null) {
            deleted = true;
          }
        });

        fs.unlinkSync(tempFile);
        await condition(() => deleted);
      });
    });
  }

  describe('when a watched file is renamed away and the destination vanishes before the event is handled', () => {
    let aside = path.join(tempDir, 'BC5_5BrHLE');
    afterEach(() => {
      if (fs.existsSync(aside)) fs.removeSync(aside);
    });

    it('reports a deletion rather than a rename, without throwing', async () => {
      // Some programs (e.g., Beyond Compare) save by renaming the original to
      // a temporary name, writing the new file, and deleting the temporary
      // file. Doing the rename and the deletion in the same tick guarantees
      // that the temporary file is gone by the time we handle the event.
      let spy = jasmine.createSpy('spy');
      PathWatcher.watch(tempFile, spy);
      await wait(20);

      fs.renameSync(tempFile, aside);
      fs.unlinkSync(aside);

      if (process.platform === 'darwin') {
        // FSEvents occasionally reports nothing at all for this sequence
        // (roughly one time in fifteen, in testing). Silence is acceptable;
        // what matters is that we neither throw nor report a rename.
        await wait(1000);
        if (spy.calls.count() > 0) {
          expect(spy).toHaveBeenCalledWith('delete', null);
        }
      } else {
        await condition(() => spy.calls.count() > 0);
        await wait(200);
        expect(spy).toHaveBeenCalledWith('delete', null);
      }
      expect(spy).not.toHaveBeenCalledWith('rename', jasmine.anything());
    });
  });

  // Once the directory containing a watched file is renamed away, the file we
  // were asked to watch no longer exists at the path we were asked to watch.
  // Writes to the file at its new location should not be reported as changes
  // to the old path. This should hold on every platform, so this block also
  // serves to keep the backends in agreement with each other.
  //
  // Linux got this wrong: we watch a file there by watching its parent
  // directory, and `inotify` watches that directory itself rather than its
  // name. A rename leaves the watch alive — the directory still exists, just
  // somewhere else — while giving us no way to learn its new path, so the
  // watch went on reporting events under the path the directory had when we
  // started watching it.
  describe('when the parent directory of a watched file is renamed', () => {
    // Directories each spec creates under the shared `tempDir`, which must be
    // gone before the next spec runs.
    let dirsToClean = [];

    afterEach(() => {
      for (let dir of dirsToClean) {
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true });
        }
      }
      dirsToClean = [];
    });

    it('stops reporting changes against the old path', async () => {
      let subDir = path.join(tempDir, 'renamed-parent');
      fs.mkdirSync(subDir);
      dirsToClean.push(subDir);
      let watchedFile = path.join(subDir, 'file');
      fs.writeFileSync(watchedFile, '');

      let spy = jasmine.createSpy('spy');
      PathWatcher.watch(watchedFile, spy);
      await wait(20);

      // First prove that the watcher works at all, so that the assertion at
      // the end can't pass merely because we set something up wrong.
      fs.writeFileSync(watchedFile, 'changed');
      await condition(() => spy.calls.count() > 0);
      expect(spy).toHaveBeenCalledWith('change', '');

      // Now rename the directory that contains the file we're watching.
      let movedDir = path.join(tempDir, 'renamed-parent-moved');
      dirsToClean.push(movedDir);
      fs.renameSync(subDir, movedDir);
      await wait(200);

      spy.calls.reset();

      // A write to the file at its _new_ path must not be reported as a change
      // to the old one.
      fs.writeFileSync(path.join(movedDir, 'file'), 'changed again');
      await wait(200);

      expect(fs.existsSync(watchedFile)).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    });

    // The previous spec can pass merely because nothing exists at the old
    // path anymore. The mistake it guards against is easier to see once
    // something does: a watcher that is still following the moved file, and
    // still reporting under the old path, would now attribute changes to the
    // wrong file.
    it('still stops reporting changes against the old path once a new file exists there', async () => {
      let subDir = path.join(tempDir, 'recreated-parent');
      fs.mkdirSync(subDir);
      dirsToClean.push(subDir);
      let watchedFile = path.join(subDir, 'file');
      fs.writeFileSync(watchedFile, '');

      let spy = jasmine.createSpy('spy');
      PathWatcher.watch(watchedFile, spy);
      await wait(20);

      fs.writeFileSync(watchedFile, 'changed');
      await condition(() => spy.calls.count() > 0);
      expect(spy).toHaveBeenCalledWith('change', '');

      let movedDir = path.join(tempDir, 'recreated-parent-moved');
      dirsToClean.push(movedDir);
      fs.renameSync(subDir, movedDir);
      await wait(200);

      // Put a different file at the path we were asked to watch. We don't
      // assert anything about how this is reported; backends are free to
      // notice it or not.
      fs.mkdirSync(subDir);
      fs.writeFileSync(watchedFile, 'a different file');
      await wait(200);

      spy.calls.reset();

      // A write to the _moved_ file must not be reported as a change to the
      // file that now lives at the old path.
      fs.writeFileSync(path.join(movedDir, 'file'), 'changed again');
      await wait(200);

      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe('when a file under a watched directory is deleted', () => {
    it('fires the callback with the change event and empty path', async () => {
      let fileUnderDir = path.join(tempDir, 'file');
      fs.writeFileSync(fileUnderDir, '');
      let done = false;

      PathWatcher.watch(tempDir, (type, path) => {
        expect(type).toBe('change');
        expect(path).toBe('');
        done = true;
      });

      fs.writeFileSync(fileUnderDir, 'what');
      await wait(200);
      fs.unlinkSync(fileUnderDir);
      await condition(() => done);
    });
  });

  describe('when a new file is created under a watched directory', () => {
    it('fires the callback with the change event and empty path', async () => {
      let newFile = path.join(tempDir, 'file');
      if (fs.existsSync(newFile)) {
        fs.unlinkSync(newFile);
      }
      let done = false;
      PathWatcher.watch(tempDir, (type, path) => {
        if (fs.existsSync(newFile)) {
          fs.unlinkSync(newFile);
        }
        expect(type).toBe('change');
        expect(path).toBe('');
        done = true;
      });

      fs.writeFileSync(newFile, 'x');
      await condition(() => done);
    });
  });

  describe('when a file under a watched directory is moved', () => {
    it('fires the callback with the change event and empty path', async () => {

      let newName = path.join(tempDir, 'file2');
      let done = false;
      PathWatcher.watch(tempDir, (type, path) => {
        expect(type).toBe('change');
        expect(path).toBe('');
        done = true;
      });

      fs.renameSync(tempFile, newName);
      await condition(() => done);
    });
  });

  describe('when an exception is thrown in the closed watcher’s callback', () => {
    it('does not crash', async () => {
      let done = false;
      let watcher = PathWatcher.watch(tempFile, (_type, _path) => {
        watcher.close();
        try {
          throw new Error('test');
        } catch (e) {
          done = true;
        }
      });

      fs.writeFileSync(tempFile, 'changed');
      await condition(() => done);
    });
  });

  if (process.platform !== 'win32') {
    describe('when watching a file that does not exist', () => {
      it('throws an error with a code #darwin #linux', () => {
        let doesNotExist = path.join(tempDir, 'does-not-exist');
        let watcher;
        try {
          watcher = PathWatcher.watch(doesNotExist, EMPTY);
        } catch (error) {
          expect(error.message).toBe('Unable to watch path');
          expect(error.code).toBe('ENOENT');
        }
        expect(watcher).toBe(undefined); // (ensure it threw)
      });
    });
  }

  describe('when watching multiple files under the same directory', () => {
    it('fires the callbacks when both of the files are modified', async () => {
      let called = 0;
      let tempFile2 = path.join(tempDir, 'file2');
      fs.writeFileSync(tempFile2, '');
      PathWatcher.watch(tempFile, () => called |= 1);
      PathWatcher.watch(tempFile2, () => called |= 2);
      fs.writeFileSync(tempFile, 'changed');
      fs.writeFileSync(tempFile2, 'changed');
      await condition(() => called === 3);
    });

    if (process.platform === 'win32') {
      it('shares the same handle watcher between the two files on #win32', () => {
        let tempFile2 = path.join(tempDir, 'file2');
        fs.writeFileSync(tempFile2, '');
        let watcher1 = PathWatcher.watch(tempFile, EMPTY);
        let watcher2 = PathWatcher.watch(tempFile2, EMPTY);
        expect(watcher1.native).toBe(watcher2.native);
      });
    }
  });

  describe('when a file is unwatched', () => {
    it('does not lock the file system tree', () => {
      let nested1 = path.join(tempDir, 'nested1');
      let nested2 = path.join(nested1, 'nested2');
      let nested3 = path.join(nested2, 'nested3');
      fs.mkdirSync(nested1);
      fs.mkdirSync(nested2);
      fs.writeFileSync(nested3, '');

      let subscription1 = PathWatcher.watch(nested1, EMPTY);
      let subscription2 = PathWatcher.watch(nested2, EMPTY);
      let subscription3 = PathWatcher.watch(nested3, EMPTY);

      subscription1.close();
      subscription2.close();
      subscription3.close();

      fs.unlinkSync(nested3);
      fs.rmdirSync(nested2);
      fs.rmdirSync(nested1);
    });
  });
});
