/** Shared Workbench source pane. The caller owns persistence and build authority. */
export const sourcePane = (actions: string) => `<div class="wb-code"><div><label for="editor" id="filename">Source</label>${actions}</div><textarea spellcheck="false" id="editor" autocomplete="off"></textarea><div id="diagnostic" tabindex="0"></div></div>`;

export function sourceEditor() {
  const file = document.querySelector<HTMLSelectElement>('#file')!;
  const editor = document.querySelector<HTMLTextAreaElement>('#editor')!;
  const diagnostic = document.getElementById('diagnostic')!;
  function show(name: string, text: string, line?: number) {
    file.value = name;
    document.getElementById('filename')!.textContent = name;
    editor.value = text;
    if (line !== undefined) {
      const lines = text.split('\n');
      const start = lines.slice(0, line - 1).reduce((n, s) => n + s.length + 1, 0);
      editor.focus();
      editor.setSelectionRange(start, start + (lines[line - 1]?.length ?? 0));
    }
  }
  return { file, editor, diagnostic, show };
}
