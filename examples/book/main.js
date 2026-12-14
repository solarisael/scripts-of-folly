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

function bookmark(reader, id) {
  const key = `folly:book:${id}`;
  let saved;

  try {
    saved = localStorage.getItem(key);
  } catch {
    status.textContent = "This browser cannot save your place. You can still read here.";
    return;
  }

  if (saved !== null) {
    try {
      reader.restore(saved);
    } catch {
      status.textContent = "This bookmark does not fit the book. Your original bookmark is unchanged.";
      return;
    }
  }

  return () => {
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
  };
}

try {
  const { default: init, Reader } = await import(new URL("./folly.js", import.meta.url).href);
  const [book] = await Promise.all([load_book(), init()]);
  const reader = Reader.from_book(JSON.stringify(book));
  const save = bookmark(reader, book.id);
  const total = book.chapters.reduce((count, chapter) => count + chapter.passages.length, 0);
  const number = (index) => { folio.textContent = `${index + 1} / ${total}`; };
  const gpu = graphics_enabled();

  root.replaceChildren();
  number(JSON.parse(reader.current()).index);
  const view = mount_reader(root, reader, {
    gpu,
    on_change({ index }) {
      number(index);
      save?.();
    },
  });

  window.addEventListener("pagehide", (event) => {
    if (event.persisted) return;

    view.dispose();
    reader.free();
  });
} catch (error) {
  root.textContent = "The book could not open. Reload the page to try again.";
  console.error(error);
}
