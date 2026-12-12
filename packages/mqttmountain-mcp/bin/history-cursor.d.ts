import type Database from 'better-sqlite3';

interface HistoryFile {
    path: string;
    connectionId: string;
    start: number;
    end: number;
}

interface HistoryCursorOptions {
    open(path: string): Database.Database;
    version(db: Database.Database): string | null;
    meta(db: Database.Database, key: string): string | null;
    unpack(blob: Buffer): Buffer;
    matches?: (topic: string, text: string) => boolean;
    normalize(value: string): string;
    positiveTerms: string[];
    startTime: number;
    endTime: number;
    topic: string | null;
    topicKeyword?: string;
    order: 'asc' | 'desc';
    offset: number;
    onFallback?(path: string): void;
}

interface HistoryCursorRow {
    connectionId: string;
    topic: string;
    time: number;
    msgIndex: number;
    size?: number;
    read(): Buffer | null;
}

export function historyCursor(
    files: HistoryFile[], opts: HistoryCursorOptions, stats?: Record<string, number>
): Generator<HistoryCursorRow>;
