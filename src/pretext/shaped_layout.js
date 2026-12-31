import {
  layoutNextRichInlineLineRange,
  materializeRichInlineLineRange,
  walkRichInlineLineRanges,
} from "@chenglou/pretext/rich-inline";
import { shaped_line_width as wasm_shaped_line_width } from "./wasm.js";

const shaped_line_width = ({ shape, width, lineIndex, lineCount }) =>
  wasm_shaped_line_width(shape, width, lineIndex, lineCount);

const cursor_is_forward = (before, after) =>
  !before ||
  after.itemIndex > before.itemIndex ||
  (after.itemIndex === before.itemIndex &&
    (after.segmentIndex > before.segmentIndex ||
      (after.segmentIndex === before.segmentIndex &&
        after.graphemeIndex > before.graphemeIndex)));

const layout_once = ({ prepared, width, shape, lineCount }) => {
  const lines = [];
  let cursor;

  while (true) {
    const targetWidth = shaped_line_width({
      shape,
      width,
      lineIndex: lines.length,
      lineCount,
    });

    const range = layoutNextRichInlineLineRange(prepared, targetWidth, cursor);

    if (!range) break;
    if (!cursor_is_forward(cursor, range.end)) break;

    const line = materializeRichInlineLineRange(prepared, range);
    line.targetWidth = targetWidth;
    lines.push(line);
    cursor = range.end;
  }

  return lines;
};

export const layout_shaped_pretext_lines = ({ prepared, width, shape }) => {
  let line_count = Math.max(
    3,
    walkRichInlineLineRanges(prepared, width * 0.68, () => {}),
  );
  let lines = [];

  for (let iteration = 0; iteration < 12; iteration += 1) {
    const next_lines = layout_once({
      prepared,
      width,
      shape,
      lineCount: Math.max(3, line_count),
    });

    const next_count = next_lines.length;
    lines = next_lines;

    if (next_count === line_count) break;

    line_count = next_count;
  }

  return lines;
};
