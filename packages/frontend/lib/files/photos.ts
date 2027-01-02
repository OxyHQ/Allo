import type { Attachment } from '../chat/record';
import { medium, type Preview } from './media';

const autoLimit = 8 * 1024 * 1024;

export function isPhoto(file: Attachment) {
  return file.kind === 'image' && medium(file.mime)?.kind === 'image';
}
export function canPreviewPhoto(file: Attachment) {
  return isPhoto(file) && Boolean(file.id) && file.plain > 0 && file.plain <= autoLimit;
}
// Keep the same bounds before and after viewability measurement. Collapsing
// offscreen rows to a button makes the list download more photos than fit and
// repeatedly revoke sources while the browser is still decoding them.
export function photoPolicy(file: Attachment, visible?: boolean, compact = false) {
  const reserve = (visible !== undefined || compact) && canPreviewPhoto(file);
  return { reserve, automatic: reserve && (visible ?? compact) };
}
export function photoAspect(file: Attachment) {
  const { width, height } = file;
  if (!width || !height || width < 0 || height < 0 || !Number.isFinite(width / height)) return;
  return width / height;
}

type Entry = {
  file: Attachment;
  refs: number;
  promise: Promise<Preview | undefined>;
  finish: (preview?: Preview) => void;
  preview?: Preview;
};
export type PhotoLease = { ready: Promise<Preview | undefined>; release(): void };

// Keys are held attachment records, never a remote id supplied by a different
// sender. Only mounted previews and the open gallery own decrypted media.
export class PhotoPool {
  private readonly entries = new Map<Attachment, Entry>();
  private queue: Entry[] = [];
  private running = 0;
  constructor(
    private open: (file: Attachment, live: () => boolean) => Promise<Preview | undefined>,
  ) {}

  private pump() {
    while (this.running < 2 && this.queue.length) {
      const entry = this.queue.shift();
      if (!entry?.refs) continue;
      this.running++;
      const live = () => this.entries.get(entry.file) === entry;
      void this.open(entry.file, live)
        .then(
          (preview) => {
            if (!live()) preview?.dispose();
            else {
              if (!preview) this.entries.delete(entry.file);
              entry.preview = preview;
              entry.finish(preview);
            }
          },
          () => {
            if (live()) this.entries.delete(entry.file);
            entry.finish();
          },
        )
        .finally(() => {
          this.running--;
          this.pump();
        });
    }
  }

  acquire(file: Attachment): PhotoLease {
    let entry = this.entries.get(file);
    if (!entry) {
      let finish!: Entry['finish'];
      const promise = new Promise<Preview | undefined>((resolve) => {
        finish = resolve;
      });
      entry = { file, refs: 0, promise, finish };
      this.entries.set(file, entry);
      this.queue.push(entry);
    }
    entry.refs++;
    this.pump();
    let held = true;
    return {
      ready: entry.promise,
      release: () => {
        if (!held) return;
        held = false;
        if (--entry.refs || this.entries.get(file) !== entry) return;
        this.entries.delete(file);
        entry.finish();
        entry.preview?.dispose();
      },
    };
  }

  // Freeze the current, opened images on demand, not an album of blank
  // placeholders. An off-screen recycled row cannot tear down a viewer.
  album(selected: Attachment, ordered: readonly Attachment[]) {
    const images: { file: Attachment; uri: string }[] = [];
    const leases: PhotoLease[] = [];
    let index = -1;
    for (const file of ordered) {
      const source = this.entries.get(file)?.preview;
      if (!source) continue;
      if (file === selected) index = images.length;
      images.push({ file, uri: source.uri });
      leases.push(this.acquire(file));
    }
    const release = () => {
      for (const lease of leases) lease.release();
    };
    if (index < 0) {
      release();
      return;
    }
    return { images, index, release };
  }

  clear() {
    this.queue = [];
    const held = Array.from(this.entries.values());
    this.entries.clear();
    for (const entry of held) {
      entry.finish();
      entry.preview?.dispose();
    }
  }
}
