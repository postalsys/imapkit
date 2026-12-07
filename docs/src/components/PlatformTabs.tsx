import React, { useEffect, useState, type ReactNode } from 'react';
import Tabs from '@theme/Tabs';

type Platform = 'windows' | 'mac' | 'linux';

// the visitor's platform, from navigator.userAgentData where the browser has it, else navigator.platform
function detectPlatform(): Platform {
    const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
    const name = (nav.userAgentData?.platform || nav.platform || '').toLowerCase();
    if (name.startsWith('mac')) {
        return 'mac';
    }
    if (name.includes('linux') && !/android/i.test(nav.userAgent)) {
        return 'linux';
    }
    return 'windows';
}

/**
 * Tabs with one TabItem per platform (windows, mac, linux). Every PlatformTabs of a page switches together, a choice
 * the visitor made is remembered, and until then the visitor's own platform is selected. `?platform=mac` in the
 * address selects one too.
 */
export default function PlatformTabs({ children }: { children: ReactNode }): ReactNode {
    const [platform, setPlatform] = useState<Platform>('windows');
    useEffect(() => setPlatform(detectPlatform()), []);
    // the server renders Windows; the key mounts the tabs again with the detected default in the browser
    return (
        <Tabs key={platform} groupId="desktop-platform" queryString="platform" defaultValue={platform}>
            {children}
        </Tabs>
    );
}
