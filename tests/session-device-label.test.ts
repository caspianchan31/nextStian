// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { deviceLabel } from '@/components/session-manager';

describe('session device label', () => {
  it('names the browser and the system', () => {
    const chrome =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    expect(deviceLabel(chrome)).toBe('Windows 上的 Chrome');
    expect(deviceLabel(`${chrome} Edg/131.0.0.0`)).toBe('Windows 上的 Edge');
    expect(deviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0')).toBe(
      'Windows 上的 Firefox',
    );
    expect(
      deviceLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('iPhone 上的 Safari');
    expect(deviceLabel(null)).toBe('未知设备');
    expect(deviceLabel('curl/8.0')).toBe('浏览器会话');
  });
});
