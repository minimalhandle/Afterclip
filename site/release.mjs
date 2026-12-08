const releases = 'https://github.com/minimalhandle/Afterclip/releases';

export async function latestRelease() {
  const response = await fetch(`${releases}/latest/download/latest.json`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`GitHub release manifest returned ${response.status}`);

  const manifest = await response.json();
  const version = manifest?.version;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error('GitHub release manifest has no stable version');
  }

  const installer = `${releases}/download/v${version}/Afterclip_${version}_x64-setup.exe`;
  if (manifest.platforms?.['windows-x86_64']?.url !== installer) {
    throw new Error('GitHub release manifest has no matching Windows installer');
  }
  return { version, url: `${releases}/tag/v${version}`, installer };
}
