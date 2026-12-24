import { cpSync, rmSync } from 'node:fs';
import path from 'node:path';

const backendRoot = path.resolve(__dirname, '..');
const source = path.join(backendRoot, 'src', 'public');
const target = path.join(backendRoot, 'dist', 'public');

rmSync(target, { recursive: true, force: true });
cpSync(source, target, { recursive: true });
