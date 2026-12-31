import {
  Archive,
  Bell,
  Book,
  Bookmark,
  BookOpen,
  Bug,
  Calendar,
  ChartColumn,
  CircleHelp,
  ClipboardList,
  Clock,
  Cloud,
  Code,
  Compass,
  Cpu,
  Database,
  FileText,
  Files,
  Flag,
  Folder,
  Globe,
  GraduationCap,
  Heart,
  House,
  Image as ImageIcon,
  Inbox,
  Info,
  KeyRound,
  Layers,
  Lightbulb,
  Link as LinkIcon,
  ListTodo,
  Lock,
  Mail,
  Map as MapIcon,
  Megaphone,
  MessageSquare,
  Package,
  Palette,
  PenTool,
  Puzzle,
  Rocket,
  Server,
  Settings,
  Shield,
  Sparkles,
  SquareCheck,
  Star,
  Target,
  Terminal,
  TrendingUp,
  TriangleAlert,
  User,
  Users,
  Wrench,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { isIconName, pageIconOf } from '@/lib/docs/page-icon';

/** The line icons offered in the picker. Only these are bundled; other names show the default icon. */
export const PAGE_LINE_ICONS: Readonly<Record<string, LucideIcon>> = {
  FileText,
  BookOpen,
  Book,
  Bookmark,
  Folder,
  Archive,
  Inbox,
  House,
  Rocket,
  Lightbulb,
  Sparkles,
  Zap,
  Star,
  Heart,
  Flag,
  Target,
  Compass,
  Map: MapIcon,
  Globe,
  Calendar,
  Clock,
  SquareCheck,
  ListTodo,
  ClipboardList,
  Code,
  Terminal,
  Database,
  Server,
  Cloud,
  Cpu,
  Bug,
  Wrench,
  Settings,
  Shield,
  Lock,
  KeyRound,
  Users,
  User,
  MessageSquare,
  Mail,
  Bell,
  Megaphone,
  ChartColumn,
  TrendingUp,
  Package,
  Layers,
  Puzzle,
  GraduationCap,
  CircleHelp,
  Info,
  TriangleAlert,
  Image: ImageIcon,
  Palette,
  PenTool,
  Link: LinkIcon,
};

export type PageIconKind = 'page' | 'parent' | 'folder';

const DEFAULT_ICONS: Record<PageIconKind, LucideIcon> = { page: FileText, parent: Files, folder: Folder };

/** The first visible character, so a long value cannot spill out of the icon cell. */
function firstGrapheme(value: string): string {
  if (typeof Intl.Segmenter !== 'function') return Array.from(value)[0] ?? '';
  for (const { segment } of new Intl.Segmenter().segment(value)) return segment;
  return '';
}

/**
 * A page, parent page or folder icon. Emoji show as text, known names as line icons, and
 * anything else, including no icon, as the grey default for `kind`.
 */
export function PageIcon({
  icon,
  kind = 'page',
  className = '',
}: {
  icon?: string;
  kind?: PageIconKind;
  className?: string;
}) {
  const value = pageIconOf(icon);
  if (value && !isIconName(value)) {
    return (
      <span data-page-icon="emoji" aria-hidden="true" className={`lg-page-icon ${className}`}>
        {firstGrapheme(value)}
      </span>
    );
  }
  const Line = value && Object.hasOwn(PAGE_LINE_ICONS, value) ? PAGE_LINE_ICONS[value] : undefined;
  const Icon = Line ?? DEFAULT_ICONS[kind];
  return (
    <span data-page-icon={Line ? 'line' : 'default'} aria-hidden="true" className={`lg-page-icon ${className}`}>
      <Icon strokeWidth={1.8} />
    </span>
  );
}
