import * as m from '@clowdy/i18n/messages';
import { Fragment, use } from 'react';

import { FileChip } from './markdown/FileChip';
import { StreamLinksContext } from './StreamLinks';
import styles from './ToolCard.module.css';

import type { ShellResult } from './shellResult';

function fileFromDirectory(path: string, cwd: string): string {
    if (/^(?:[/\\]|[A-Za-z]:[/\\])/.test(path)) return path;
    const separator = cwd.includes('\\') && !cwd.includes('/') ? '\\' : '/';
    return cwd.replace(/[/\\]+$/, '') + separator + path;
}

export function ShellResultPreview({ result, cwd }: { result: ShellResult; cwd?: string }) {
    const links = use(StreamLinksContext);
    if (result.kind === 'matches') {
        const directory = cwd ?? links.cwd;
        return (
            <div className={styles.shellResult}>
                <div className={styles.resultCaption}>{m.desktop_shell_result_matches({ count: result.count })}</div>
                <ul className={styles.matches}>
                    {result.matches.map(({ path, line, text }, index) => (
                        <li key={`${path}:${line}:${index}`}>
                            {directory && !links.machineContentUnavailable ? (
                                <FileChip
                                    path={fileFromDirectory(path, directory)}
                                    lines={line}
                                    selectLine={Number(line)}
                                />
                            ) : (
                                <code>
                                    {path}:{line}
                                </code>
                            )}
                            <code className={styles.matchText}>{text}</code>
                        </li>
                    ))}
                </ul>
            </div>
        );
    }
    if (result.kind === 'stat')
        return (
            <div className={styles.shellResult} data-shell-result="stat">
                <span>{m.desktop_shell_result_files_changed({ count: result.files })}</span>
                <span className={styles.diff}>
                    <span className={styles.added}>{`+${result.added}`}</span>
                    <span className={styles.removed}>{`−${result.removed}`}</span>
                </span>
            </div>
        );
    if (result.kind === 'tests')
        return (
            <div className={styles.shellResult} data-shell-result="tests">
                {result.passed !== undefined && (
                    <span className={styles.added}>{m.desktop_shell_result_passed({ count: result.passed })}</span>
                )}
                {result.failed !== undefined && (
                    <span className={result.failed > 0 ? styles.removed : undefined}>
                        {m.desktop_shell_result_failed({ count: result.failed })}
                    </span>
                )}
                {result.skipped !== undefined && (
                    <span>{m.desktop_shell_result_skipped({ count: result.skipped })}</span>
                )}
            </div>
        );
    return null;
}

export function ShellPatch({ lines }: { lines: readonly string[] }) {
    return lines.map((line, index) => {
        const tone = line.startsWith('+')
            ? styles.added
            : line.startsWith('-')
              ? styles.removed
              : line.startsWith('@@')
                ? styles.patchHunk
                : undefined;
        return (
            <Fragment key={index}>
                {index > 0 && '\n'}
                {tone ? <span className={tone}>{line}</span> : line}
            </Fragment>
        );
    });
}
