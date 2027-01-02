const { AndroidConfig, withAndroidManifest } = require('expo/config-plugins');

// TAndroidLame declares allowBackup=true. Give Expo's explicit app policy
// precedence without replacing merge rules from other config plugins.
module.exports = function withAndroidBackupPolicy(config) {
  if (config.android?.allowBackup === undefined) return config;
  return withAndroidManifest(config, (mod) => {
    const manifest = AndroidConfig.Manifest.ensureToolsAvailable(mod.modResults);
    const attributes = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest).$;
    const overrides = new Set(
      (attributes['tools:replace'] ?? '')
        .split(',')
        .map((key) => key.trim())
        .filter(Boolean),
    );
    overrides.add('android:allowBackup');
    attributes['tools:replace'] = [...overrides].join(',');
    return mod;
  });
};
