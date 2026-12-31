/// <reference types="@capacitor/local-notifications" />
/// <reference types="@capacitor/push-notifications" />

import { KeyboardResize } from '@capacitor/keyboard';

import type { CapacitorConfig } from '@capacitor/cli';

const nightly = process.env.CLOWDY_MOBILE_CHANNEL === 'nightly';
const config: CapacitorConfig = {
    appId: nightly ? 'app.clowdy.mobile.nightly' : 'app.clowdy.mobile',
    appName: nightly ? 'Clowdy Nightly' : 'Clowdy',
    webDir: 'dist',
    plugins: {
        CapacitorHttp: { enabled: false },
        SystemBars: { insetsHandling: 'css' },
        Keyboard: { resize: KeyboardResize.None, resizeOnFullScreen: false },
        LocalNotifications: { smallIcon: 'ic_stat_clowdy' },
        PushNotifications: { presentationOptions: [] },
        SplashScreen: { launchAutoHide: false },
    },
    ios: { contentInset: 'never', allowsLinkPreview: false, scrollEnabled: false },
    android: { backgroundColor: '#242526' },
};

export default config;
