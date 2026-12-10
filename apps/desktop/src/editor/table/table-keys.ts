import { Extension, type Editor } from '@tiptap/core';
import { handleTableShortcut, type TableShortcut } from './table-actions';

/**
 * Inside a table, Alt+Arrow and Mod+Arrow insert rows or columns.
 * Mod+Shift+Arrow deletes them. Outside tables the keys keep their normal behavior.
 */
export const tableKeys = Extension.create({
  name: 'tableKeys',

  addKeyboardShortcuts() {
    const bind = (shortcut: TableShortcut) => () => handleTableShortcut(this.editor as Editor, shortcut);
    return {
      'Alt-ArrowUp': bind('addRowBefore'),
      'Alt-ArrowDown': bind('addRowAfter'),
      'Alt-ArrowLeft': bind('addColumnBefore'),
      'Alt-ArrowRight': bind('addColumnAfter'),
      'Mod-ArrowUp': bind('addRowBefore'),
      'Mod-ArrowDown': bind('addRowAfter'),
      'Mod-ArrowLeft': bind('addColumnBefore'),
      'Mod-ArrowRight': bind('addColumnAfter'),
      'Mod-Shift-ArrowUp': bind('deleteRow'),
      'Mod-Shift-ArrowDown': bind('deleteRow'),
      'Mod-Shift-ArrowLeft': bind('deleteColumn'),
      'Mod-Shift-ArrowRight': bind('deleteColumn'),
    };
  },
});
