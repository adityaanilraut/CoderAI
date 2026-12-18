import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import lua from 'highlight.js/lib/languages/lua';
import makefile from 'highlight.js/lib/languages/makefile';
import markdown from 'highlight.js/lib/languages/markdown';
import plaintext from 'highlight.js/lib/languages/plaintext';
import python from 'highlight.js/lib/languages/python';
import ruby from 'highlight.js/lib/languages/ruby';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import swift from 'highlight.js/lib/languages/swift';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { Parser } from 'htmlparser2';

const languages = {
  bash, c, cpp, csharp, css, diff, go, ini, java, javascript, json, kotlin, lua, makefile,
  markdown, plaintext, python, ruby, rust, sql, swift, typescript, xml, yaml,
};
for (const [name, grammar] of Object.entries(languages)) hljs.registerLanguage(name, grammar);

type Style = (text: string) => string;

export function highlightCode(code: string, language: string | undefined, styles: Readonly<Record<string, Style>>): string[] {
  const normalized = language?.trim().toLowerCase();
  if (!normalized || !hljs.getLanguage(normalized)) return code.split('\n');
  const scopes: (Style | undefined)[] = [];
  let output = '';
  let pending = '';
  let pendingStyle: Style | undefined;
  function flush(): void {
    if (!pending) return;
    output += pendingStyle ? pendingStyle(pending) : pending;
    pending = '';
  }
  const parser = new Parser({
    onopentag(_name, attributes) {
      const scope = attributes['class']?.split(' ').find(name => name.startsWith('hljs-'))?.slice(5);
      scopes.push(scope && Object.hasOwn(styles, scope) ? styles[scope] : scopes.at(-1));
    },
    ontext(text) {
      const style = scopes.at(-1);
      if (style !== pendingStyle) flush();
      pendingStyle = style;
      pending += text;
    },
    onclosetag() { scopes.pop(); },
  });
  try {
    parser.end(hljs.highlight(code, { language: normalized, ignoreIllegals: true }).value);
    flush();
    return output.split('\n');
  } catch {
    return code.split('\n');
  }
}
