const { oxySplashScreenPlugin } = require('@oxy.so/expo-splash/config');
const { version } = require('./package.json');

module.exports = () => {
  const dev = process.env.APP_VARIANT === 'development';
  const id = dev ? 'you.allo.app.dev' : 'you.allo.app';
  const [major, minor, patch] = version.split('.').map(Number);
  const build = major * 1000000 + minor * 1000 + patch;
  return {
    expo: {
      name: dev ? 'Allo (Dev)' : 'Allo',
      slug: 'allo',
      owner: 'oxyhq',
      scheme: 'allo',
      version,
      icon: './assets/images/allo-icon.png',
      userInterfaceStyle: 'automatic',
      experiments: { reactCompiler: true, typedRoutes: true },
      platforms: ['android', 'web'],
      android: {
        package: id,
        allowBackup: false,
        versionCode: build,
        adaptiveIcon: {
          foregroundImage: './assets/images/allo-icon_foreground.png',
          backgroundImage: './assets/images/allo-icon_background.png',
          monochromeImage: './assets/images/allo-icon_monochrome.png',
        },
        ...(!dev && { googleServicesFile: '../../google-services.json' }),
        intentFilters: [
          {
            action: 'VIEW',
            autoVerify: true,
            data: [{ scheme: 'https', host: 'allo.you' }],
            category: ['BROWSABLE', 'DEFAULT'],
          },
        ],
      },
      ios: {
        bundleIdentifier: id,
        buildNumber: String(build),
        associatedDomains: ['applinks:allo.you'],
      },
      web: { bundler: 'metro', output: 'single', favicon: './public/favicon.ico' },
      plugins: [
        ['expo-router', { asyncRoutes: { web: false } }],
        oxySplashScreenPlugin({
          image: './assets/images/splash-logo.png',
          imageWidth: 176,
          backgroundColor: '#0B0B0F',
        }),
        '@oxy.so/expo-splash',
        'expo-notifications',
        'expo-image-picker',
        'expo-video',
        '@livekit/react-native-expo-plugin',
        '@config-plugins/react-native-webrtc',
        ['expo-audio', { enableBackgroundPlayback: false, enableBackgroundRecording: false }],
        'expo-secure-store',
        [
          'expo-build-properties',
          {
            android: {
              minSdkVersion: 26,
              // The 144.2.0 WebRTC AAR uses the prefixed JNI namespace.
              extraProguardRules: '-keep class livekit.org.jni_zero.** { *; }',
            },
          },
        ],
        'expo-web-browser',
        '@oxy.so/services/plugins/withOxySharedPermissions',
        './plugins/withAndroidBackupPolicy',
      ],
      extra: {
        eas: { projectId: '47bac898-ae20-479b-ab0f-2d8ab2770c83' },
        router: { origin: false },
      },
    },
  };
};
