import path from 'node:path';
import type { FileSystemPort } from './ports';
import { NodeFileSystemPort } from './ports';
import { createCoreError } from './state-machine';
import type { BundledToolPaths, CoreError, ToolFileCheck, ToolHealthReport } from './types';

export interface ToolManifestEntry {
  filename: string;
  category: 'executable' | 'dll' | 'asset' | 'license';
  required: boolean;
  minBytes: number;
  expectedSha256: string;
}

export const TOOL_MANIFEST: readonly ToolManifestEntry[] = [
  {
    filename: 'adb.exe',
    category: 'executable',
    required: true,
    minBytes: 1024,
    expectedSha256: '957E46B8615F7AF5B7292A2DDABE98D2E61940C3FB2B0545756507F080613E71',
  },
  {
    filename: 'AdbWinApi.dll',
    category: 'dll',
    required: true,
    minBytes: 1024,
    expectedSha256: '120BEF587119C6CB926B86B9BE90FDFBCE38937588EAE28CD91A94CE63C7B965',
  },
  {
    filename: 'AdbWinUsbApi.dll',
    category: 'dll',
    required: true,
    minBytes: 1024,
    expectedSha256: '6CA69A2CA0E31309C087D288F058977D421AD03500E4C3E1DBD981241A069C60',
  },
  {
    filename: 'scrcpy.exe',
    category: 'executable',
    required: true,
    minBytes: 1024,
    expectedSha256: '575CA1284345C7B3975585BC61B66D564A9A4F1ECB28FBB4C599C92A124054A9',
  },
  {
    filename: 'scrcpy-server',
    category: 'asset',
    required: true,
    minBytes: 1024,
    expectedSha256: 'DEACB991ED2509715160FFDC7907E47B4160EB30D1566217E9047FD5B8850CAE',
  },
  {
    filename: 'SDL3.dll',
    category: 'dll',
    required: true,
    minBytes: 1024,
    expectedSha256: '0619EB2DA6032984DC6E2098897AEACDBD66B0415BB87BC03E628159BA60B15D',
  },
  {
    filename: 'avcodec-62.dll',
    category: 'dll',
    required: true,
    minBytes: 1024,
    expectedSha256: '7179DE2B132E78EB0A76458A0A3859DFE1EDCBB6D2EEB4A456F03F7AE96D5B66',
  },
  {
    filename: 'avformat-62.dll',
    category: 'dll',
    required: true,
    minBytes: 1024,
    expectedSha256: '7232316ACCE00371D89F589748B570D95885EA6BBFC1972A0A9D3B884903EEE1',
  },
  {
    filename: 'avutil-60.dll',
    category: 'dll',
    required: true,
    minBytes: 1024,
    expectedSha256: '3D6170DD68549C6F39B8D8710A37F79D9678905DF705A8B0A6BC7EA9037DADDF',
  },
  {
    filename: 'swresample-6.dll',
    category: 'dll',
    required: true,
    minBytes: 1024,
    expectedSha256: '4CC809D2CD822E186906FBC9D8A0ACFFA937E35DE1282B2E2AB7346CFED96FED',
  },
  {
    filename: 'libusb-1.0.dll',
    category: 'dll',
    required: true,
    minBytes: 1024,
    expectedSha256: '8EC130918A476B0DBD114C803E71314360608CEABDD2B6F38C83F6F208C608E0',
  },
  {
    filename: 'scrcpy.png',
    category: 'asset',
    required: true,
    minBytes: 64,
    expectedSha256: '8E8CA237898FAA16014CDD118396AF53405B423F3DB0508C50CC3EDCE08EB313',
  },
  {
    filename: 'disconnected.png',
    category: 'asset',
    required: true,
    minBytes: 64,
    expectedSha256: 'E394873CD3E2CC3AB0CCA6212B10ED2A8A0FAD11A05675C8A9FA6F26F3AE12C0',
  },
  {
    filename: 'VirtualDesktop11-24H2.exe',
    category: 'executable',
    required: false,
    minBytes: 1024,
    expectedSha256: 'F3799B4A542BAD7F0F2267E224BF6885F0599E444EF58394D449FD30269E3014',
  },
  {
    filename: 'LICENSE.txt',
    category: 'license',
    required: false,
    minBytes: 64,
    expectedSha256: 'C3E9E28510432A156BD5907D4D728862237D1AC410B5266377DF587B03404906',
  },
];

export interface ToolResolveOptions {
  isPackaged?: boolean;
  resourcesPath?: string;
  appRoot?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  binDirOverride?: string;
}

export interface ToolVerifyOptions extends ToolResolveOptions {
  verifySha256?: boolean;
  strictSha256?: boolean;
  requireLicense?: boolean;
}

export function buildBundledToolPaths(binDir: string): BundledToolPaths {
  return {
    binDir,
    adbPath: path.join(binDir, 'adb.exe'),
    scrcpyPath: path.join(binDir, 'scrcpy.exe'),
    scrcpyServerPath: path.join(binDir, 'scrcpy-server'),
    virtualDesktopPath: path.join(binDir, 'VirtualDesktop11-24H2.exe'),
  };
}

export function buildToolChildEnv(
  tools: BundledToolPaths,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    ADB: tools.adbPath,
    SCRCPY_SERVER_PATH: tools.scrcpyServerPath,
  };
}

export function classifyToolHealthError(report: ToolHealthReport): CoreError | null {
  if (report.ok) {
    return null;
  }
  if (report.missingRequired.length > 0) {
    return createCoreError('TOOLS_MISSING', {
      details: `Missing required files in ${report.paths.binDir}: ${report.missingRequired.join(', ')}`,
    });
  }
  if (report.corruptFiles.length > 0) {
    return createCoreError('TOOLS_CORRUPT', {
      details: `Damaged or invalid files in ${report.paths.binDir}: ${report.corruptFiles.join(', ')}`,
    });
  }
  return createCoreError('TOOLS_MISSING', {
    details: `Tool verification failed in ${report.paths.binDir}`,
  });
}

export class ToolResolver {
  private readonly fs: FileSystemPort;

  constructor(fs?: FileSystemPort) {
    this.fs = fs ?? new NodeFileSystemPort();
  }

  async resolveBinDir(options?: ToolResolveOptions): Promise<string> {
    const override = options?.binDirOverride?.trim();
    if (override) {
      return override;
    }

    const envOverride = (options?.env ?? process.env).THORDDD_BIN_DIR?.trim();
    if (envOverride) {
      return envOverride;
    }

    if (options?.isPackaged) {
      const processWithResources = process as NodeJS.Process & { resourcesPath?: string };
      const resourcesPath =
        options.resourcesPath ?? processWithResources.resourcesPath ?? process.cwd();
      return path.join(resourcesPath, 'bin');
    }

    const appRoot = options?.appRoot ?? process.cwd();
    const cwd = options?.cwd ?? process.cwd();
    const candidates = [path.resolve(appRoot, '..', 'bin'), path.resolve(cwd, 'bin')];

    for (const candidate of candidates) {
      const stat = await this.fs.stat(candidate);
      if (stat?.isDirectory) {
        return candidate;
      }
    }

    return candidates[0]!;
  }

  async verify(options?: ToolVerifyOptions): Promise<ToolHealthReport> {
    const binDir = await this.resolveBinDir(options);
    const paths = buildBundledToolPaths(binDir);
    const missingRequired: string[] = [];
    const corruptFiles: string[] = [];
    const warnings: string[] = [];
    const files: ToolFileCheck[] = [];

    let virtualDesktopAvailable = false;

    for (const entry of TOOL_MANIFEST) {
      const filePath = path.join(binDir, entry.filename);
      const stat = await this.fs.stat(filePath);
      let exists = Boolean(stat?.isFile);
      let sizeBytes = stat?.isFile ? stat.sizeBytes : 0;

      const isHardRequired =
        entry.required || (entry.category === 'license' && Boolean(options?.requireLicense));

      let sha256Match: boolean | undefined;
      let readError: string | undefined;
      if (exists && sizeBytes > 0 && options?.verifySha256) {
        try {
          const digest = (await this.fs.computeSha256(filePath)).toUpperCase();
          sha256Match = digest === entry.expectedSha256.toUpperCase();
        } catch (err) {
          const code =
            typeof err === 'object' && err !== null && 'code' in err
              ? (err as { code?: unknown }).code
              : undefined;
          if (code === 'ENOENT') {
            exists = false;
            sizeBytes = 0;
          } else {
            sha256Match = false;
            readError =
              typeof code === 'string' && code.length > 0
                ? code
                : err instanceof Error && err.message.trim().length > 0
                  ? err.message
                  : 'read error';
          }
        }
      }

      files.push({
        filename: entry.filename,
        path: filePath,
        category: entry.category,
        required: isHardRequired,
        exists,
        sizeBytes,
        ...(sha256Match !== undefined ? { sha256Match } : {}),
      });

      if (!exists) {
        if (isHardRequired) {
          missingRequired.push(entry.filename);
        } else if (entry.filename === 'VirtualDesktop11-24H2.exe') {
          warnings.push(
            'VirtualDesktop11-24H2.exe is missing; dual-screen sessions will open on the active Windows desktop.',
          );
        } else {
          warnings.push(`Optional file ${entry.filename} is missing.`);
        }
        continue;
      }

      if (readError !== undefined) {
        if (isHardRequired) {
          corruptFiles.push(entry.filename);
          warnings.push(`Failed to read ${entry.filename} during integrity check (${readError}).`);
        } else if (entry.filename === 'VirtualDesktop11-24H2.exe') {
          warnings.push(
            `VirtualDesktop11-24H2.exe could not be read (${readError}); dedicated Virtual Desktop isolation is disabled.`,
          );
        } else {
          warnings.push(`Optional file ${entry.filename} could not be read (${readError}).`);
        }
        continue;
      }

      const tooSmall = sizeBytes === 0 || sizeBytes < entry.minBytes;
      if (tooSmall) {
        if (isHardRequired) {
          corruptFiles.push(entry.filename);
        } else if (entry.filename === 'VirtualDesktop11-24H2.exe') {
          warnings.push(
            'VirtualDesktop11-24H2.exe appears empty or damaged; dedicated Virtual Desktop isolation is disabled.',
          );
        } else {
          warnings.push(`Optional file ${entry.filename} appears empty or damaged.`);
        }
        continue;
      }

      if (sha256Match === false) {
        if (options?.strictSha256 && isHardRequired) {
          corruptFiles.push(entry.filename);
        } else {
          warnings.push(`SHA-256 mismatch for ${entry.filename} (non-baseline build).`);
        }
      }

      if (entry.filename === 'VirtualDesktop11-24H2.exe') {
        virtualDesktopAvailable = sha256Match !== false || !options?.strictSha256;
      }
    }

    const ok = missingRequired.length === 0 && corruptFiles.length === 0;
    return {
      ok,
      paths,
      virtualDesktopAvailable,
      missingRequired,
      corruptFiles,
      warnings,
      files,
    };
  }
}
