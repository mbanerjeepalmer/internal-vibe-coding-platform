/**
 * Minimal, dependency-free markdown renderer for agent chat messages.
 * Escapes all input first, then re-introduces a small set of tags for the
 * subset of markdown opencode's models actually emit (headers, bold/italic,
 * inline code, fenced code blocks, bullet/numbered lists, links, paragraphs)
 * — deliberately narrow rather than pulling in a full markdown + sanitizer
 * dependency pair for chat bubbles.
 */

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function renderInline(text: string): string {
	return text
		.replace(/`([^`]+)`/g, '<code class="rounded bg-slate-100 px-1 py-0.5 text-[0.85em]">$1</code>')
		.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
		.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>')
		.replace(
			/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
			'<a href="$2" target="_blank" rel="noopener noreferrer" class="text-blue-600 underline">$1</a>'
		);
}

export function renderMarkdown(raw: string): string {
	const escaped = escapeHtml(raw);
	const lines = escaped.split('\n');
	const html: string[] = [];
	let listItems: string[] = [];
	let inCodeBlock = false;
	const codeLines: string[] = [];

	const flushList = () => {
		if (listItems.length) {
			html.push(`<ul class="my-1 list-disc space-y-0.5 pl-5">${listItems.join('')}</ul>`);
			listItems = [];
		}
	};

	for (const line of lines) {
		if (line.trim().startsWith('```')) {
			if (inCodeBlock) {
				html.push(
					`<pre class="my-1 overflow-x-auto rounded bg-slate-100 p-2 text-xs"><code>${codeLines.join('\n')}</code></pre>`
				);
				codeLines.length = 0;
			} else {
				flushList();
			}
			inCodeBlock = !inCodeBlock;
			continue;
		}
		if (inCodeBlock) {
			codeLines.push(line);
			continue;
		}

		const heading = line.match(/^(#{1,4})\s+(.*)$/);
		if (heading) {
			flushList();
			const level = heading[1].length + 2; // ## -> h4, ### -> h5, keeps chat bubbles proportionate
			html.push(`<h${level} class="mt-2 mb-1 font-semibold">${renderInline(heading[2])}</h${level}>`);
			continue;
		}

		const bullet = line.match(/^\s*[-*]\s+(.*)$/);
		if (bullet) {
			listItems.push(`<li>${renderInline(bullet[1])}</li>`);
			continue;
		}

		flushList();
		if (line.trim() === '') {
			html.push('');
		} else {
			html.push(`<p class="my-1 first:mt-0 last:mb-0">${renderInline(line)}</p>`);
		}
	}
	flushList();

	return html.filter((l) => l !== '').join('');
}
