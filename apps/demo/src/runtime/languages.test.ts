import { expect, it } from 'vitest';

import { splitMessage } from '../../plugins/lightMessages';

const MESSAGE = `import * as registry from '../registry.js'
import { getLocale, experimentalStaticLocale } from '../runtime.js';

export const files_left = /** @type {any} */ ((i, options = {}) => {
	const locale = experimentalStaticLocale ?? options.locale ?? getLocale()
	if (locale === "es") {
		const category = registry.plural("es", i?.count, {}, true);
		if (category === "one") return /** @type {any} */ (\`\${i?.count} archivo\`);
		return /** @type {any} */ (\`\${i?.count} archivos\`)
	}
	if (locale === "ru") return /** @type {any} */ (\`Файлы:

\${i?.count}\`)
	return /** @type {any} */ (\`\${i?.count} files\`)
});`;

it('takes the translations out of a message', () => {
    const { name, code, translations } = splitMessage(MESSAGE);

    expect(name).toBe('files_left');
    expect(code).not.toMatch(/archivo|Файлы|const locale/);
    expect(code).toContain("globalThis.clowdyDemoTranslate?.('files_left', i, options)");
    expect(code).toContain('files`)');
    expect(translations.es).toMatch(/^\{[\s\S]*archivos[\s\S]*\}$/);
    expect(translations.ru).toMatch(/^return [\s\S]*Файлы:\n\n/);
});
