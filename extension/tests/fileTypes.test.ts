import { expect, it } from "vitest";
import { mimeTypeOf, typedFiles } from "../src/tools/fileTypes.ts";

it.each([
  ["PXL_20261219_092428479.MP.jpg", "image/jpeg"], ["mozaika.JPEG", "image/jpeg"], ["a.png", "image/png"], ["a.gif", "image/gif"],
  ["a.webp", "image/webp"], ["IMG_1.HEIC", "image/heic"], ["smlouva.pdf", "application/pdf"],
  ["a.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["a.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"], ["a.txt", "text/plain"], ["a.zip", "application/zip"],
])("names the MIME type of %s from its extension", (name, type) =>
{
  expect(mimeTypeOf(name)).toBe(type);
});

it.each(["data.bin", "README", ".jpg", "a.", "archive.tar.unknown"])("falls back to application/octet-stream for %s", name =>
{
  expect(mimeTypeOf(name)).toBe("application/octet-stream");
});

it("adds the type to each passed file and keeps its name and data", () =>
{
  expect(typedFiles([{ name: "a.jpg", data: "QUJD" }])).toEqual([{ name: "a.jpg", data: "QUJD", type: "image/jpeg" }]);
});
