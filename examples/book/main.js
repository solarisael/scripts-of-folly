import { graphics_enabled } from "./graphics.js";
import { mount_reader } from "../../src/book/reader.js";

const root = document.querySelector("main");
const status = document.querySelector("#status");
const folio = document.querySelector("#folio");

async function read_json(path) {
  const response = await fetch(path);

  if (!response.ok) throw new Error(`${path}: ${response.status}`);

  return response.json();
}

async function load_book() {
  const book = await read_json("./book.json");
  book.chapters = await Promise.all(book.chapters.map(read_json));

  return book;
}

async function open_book() {
  const { default: init, Reader } = await import(new URL("./folly.js", import.meta.url).href);
  const [book] = await Promise.all([load_book(), init()]);
  const total = book.chapters.reduce((count, chapter) => count + chapter.passages.length, 0);
  const key = `folly:book:${book.id}`;
  const reader = Reader.from_book(JSON.stringify(book));
  let mounted;

  // null means no bookmark yet; undefined means we must not write.
  let saved;

  function number(index) {
    folio.textContent = `${index + 1} / ${total}`;
  }

  function on_change({ index }) {
    number(index);

    if (saved === undefined) return;

    const next = reader.save();

    try {
      if (localStorage.getItem(key) !== saved) {
        status.textContent = "Another tab changed your bookmark. Reload to use it.";
        return;
      }

      localStorage.setItem(key, next);
      saved = next;
    } catch {
      status.textContent = "This browser could not save your place. You can still read here.";
    }
  }

  function close(event) {
    if (event?.persisted) return;

    window.removeEventListener("pagehide", close);
    mounted?.dispose();
    reader.free();
  }

  try {
    saved = localStorage.getItem(key);
  } catch {
    status.textContent = "This browser cannot save your place. You can still read here.";
  }

  try {
    root.replaceChildren();
    mounted = mount_reader(root, reader, {
      gpu: graphics_enabled(),
      bookmark: saved,
      on_restore_error() {
        saved = undefined;
        status.textContent = "This bookmark does not fit the book. Your original bookmark is unchanged.";
      },
      on_change,
    });

    number(mounted.initial_index);
    window.addEventListener("pagehide", close);
  } catch (error) {
    close();
    throw error;
  }
}

try {
  await open_book();
} catch (error) {
  root.textContent = "The book could not open. Reload the page to try again.";
  console.error(error);
}
