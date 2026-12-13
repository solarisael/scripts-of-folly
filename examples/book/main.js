import { mount_reader } from "../../src/book/reader.js";

const root = document.querySelector("main");

async function load_chapter() {
  const response = await fetch("./chapter.json");

  if (!response.ok) throw new Error(`Chapter request failed: ${response.status}`);

  return response.text();
}

try {
  const { default: init, Reader } = await import(new URL("./folly.js", import.meta.url).href);
  const [chapter] = await Promise.all([load_chapter(), init()]);
  const reader = new Reader(chapter);
  const gpu = new URLSearchParams(location.search).get("gpu") !== "off";

  root.replaceChildren();
  const view = mount_reader(root, reader, { gpu });

  window.addEventListener("pagehide", (event) => {
    if (event.persisted) return;

    view.dispose();
    reader.free();
  });
} catch (error) {
  root.textContent = "The chapter could not open. Reload the page to try again.";
  console.error(error);
}
