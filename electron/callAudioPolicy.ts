/** Prevent Chromium WebRTC from altering the native Windows microphone gain. */
export function preserveWindowsMicLevel(commandLine: { getSwitchValue(name: string): string; appendSwitch(name: string, value: string): void }, platform: NodeJS.Platform): void {
  if (platform !== 'win32') return;
  const name = 'disable-features';
  const feature = 'WebRtcAllowInputVolumeAdjustment';
  const features = commandLine.getSwitchValue(name).split(',').map((entry) => entry.trim()).filter(Boolean);
  if (!features.includes(feature)) commandLine.appendSwitch(name, [...features, feature].join(','));
}
