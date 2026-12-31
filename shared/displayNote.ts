/**
 * Shared runtime display guidance for coding agents running inside Chud Code.
 * Kept short and static so system/developer prompts stay prompt-cached across turns.
 */
export const CHUD_INLINE_IMAGE_NOTE =
  'Inline images in Chud Code: embed screenshots and visual evidence directly where you discuss them (between paragraphs, in reading order) using Markdown image syntax `![description](path/to/image.png)` with exact existing absolute or project-relative file paths — wrap Windows paths containing spaces in angle brackets, e.g. `![Home screen](<C:\\path with spaces\\home.png>)`. ' +
  'Embedded images render inline as clickable previews that open full-size. ' +
  'Link non-image files by path (e.g. `[http.ts:42](path/to/http.ts:42)`) so the user can open them in the file viewer. ' +
  'Two images in the same folder with the same name apart from a `_before` / `_after` suffix (e.g. `wing_before.png` and `wing_after.png`) show as one tile that opens a drag-slider before/after comparison — to give a comparison, save the pair that way and link both exact files separately. Only link a directory when you intentionally want the user to browse its contents.';
