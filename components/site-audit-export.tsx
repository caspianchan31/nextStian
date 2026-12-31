'use client';

import { Download } from 'lucide-react';
import { useSessionState } from '@/lib/client/session';

/** Account and instance events belong to no space, so only the site owner can download them. */
export function SiteAuditExport() {
  const session = useSessionState();
  if (session?.user?.role !== 'owner') return null;
  return (
    <section className="min-w-0 px-5 pb-8 sm:px-7" aria-labelledby="site-audit-title">
      <h2 id="site-audit-title" className="text-[15px] font-semibold text-[var(--lg-text)]">
        站点审计日志
      </h2>
      <p className="mt-1 text-[12.5px] text-[var(--lg-text-3)]">
        账号停用、密码重置、账号恢复等不属于任何空间的操作。邮箱和凭据已脱敏。
      </p>
      <div className="mt-3 flex gap-2">
        {(['csv', 'json'] as const).map((format) => (
          <a key={format} className="lg-btn lg-btn-sm" href={`/api/admin/audit/export?format=${format}`} download>
            <Download className="h-3.5 w-3.5" />
            导出 {format.toUpperCase()}
          </a>
        ))}
      </div>
    </section>
  );
}
