import * as fs from 'fs';
import * as path from 'path';

export function loadScript(fileName: string): string {
    return fs.readFileSync(path.resolve(__dirname, '..', 'scripts', fileName), 'utf8');
}
