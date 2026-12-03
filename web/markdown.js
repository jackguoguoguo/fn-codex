"use strict";

const conversationMarkdown = window.markdownit({
  html: false,
  breaks: true,
  linkify: true,
  highlight(code, language) {
    if (code.length <= 30000 && language && window.hljs?.getLanguage(language)) {
      return window.hljs.highlight(code, {language, ignoreIllegals: true}).value;
    }
    return "";
  },
});

const isNASPath = url => /^\/(?!\/)/.test(url) && !url.includes("\\");
conversationMarkdown.validateLink = url => isNASPath(url) || /^(?:https?:\/\/|mailto:)/i.test(url);
conversationMarkdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
  const token = tokens[index];
  const href = token.attrGet("href") || "";
  if (isNASPath(href)) {
    token.attrSet("href", "#fileBrowser");
    token.attrSet("data-nas-path", href);
    token.attrSet("title", "打开所在文件夹");
  } else {
    token.attrSet("target", "_blank");
    token.attrSet("rel", "noopener noreferrer");
  }
  return renderer.renderToken(tokens, index, options);
};
conversationMarkdown.renderer.rules.image = (tokens, index) =>
  conversationMarkdown.utils.escapeHtml(tokens[index].content);
conversationMarkdown.renderer.rules.table_open = () => '<div class="markdown-table"><table>';
conversationMarkdown.renderer.rules.table_close = () => "</table></div>\n";

for (const type of ["th_open", "td_open"]) {
  conversationMarkdown.renderer.rules[type] = (tokens, index, options, env, renderer) => {
    const token = tokens[index];
    const attr = token.attrIndex("style");
    if (attr >= 0) {
      const alignment = token.attrs[attr][1].match(/^text-align:(left|center|right)$/)?.[1];
      token.attrs.splice(attr, 1);
      if (alignment) token.attrJoin("class", `align-${alignment}`);
    }
    return renderer.renderToken(tokens, index, options);
  };
}

function renderContent(target, text, entry) {
  if (entry.markdownText !== text) {
    entry.markdownHTML = conversationMarkdown.render(text);
    entry.markdownText = text;
  }
  target.classList.add("markdown");
  target.innerHTML = entry.markdownHTML;
}
