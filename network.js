import os from 'os';

export function getLocalIp() {
    const interfaces = os.networkInterfaces();
    const skipPatterns = [
        'tailscale', 'zt', 'tun', 'tap', 'vpn', 'veth', 'vethernet',
        'wsl', 'hyper-v', 'default switch', 'docker', 'br-', 'vbox', 'vmware', 'virtual'
    ];

    const candidates = [];

    for (const name of Object.keys(interfaces)) {
        const lowerName = name.toLowerCase();
        if (skipPatterns.some(p => lowerName.includes(p))) continue;

        for (const iface of interfaces[name] || []) {
            if (iface.family !== 'IPv4' || iface.internal) continue;
            if (iface.address.startsWith('100.') || iface.address.startsWith('169.254.')) continue;
            candidates.push(iface.address);
        }
    }

    const preferred =
        candidates.find(ip => ip.startsWith('192.168.')) ||
        candidates.find(ip => ip.startsWith('10.')) ||
        candidates[0];

    return preferred || '127.0.0.1';
}