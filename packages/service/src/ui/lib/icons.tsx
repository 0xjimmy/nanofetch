import type { JSX } from "preact";

export {
  ArrowLeftRight,
  ArrowRight,
  Bookmark,
  Bold,
  ChevronUp,
  Circle,
  Clock,
  CircleCheck as CheckCircle,
  CircleArrowUp,
  ExternalLink,
  Info,
  Italic,
  GitBranch,
  GitFork,
  Loader,
  Menu,
  MoveUp,
  MoveVertical,
  Minus,
  PanelRight,
  Settings,
  Share,
  ShoppingBag,
  Terminal,
  Trash,
  Type,
  TriangleExclamationPoint as AlertTriangle,
  type LucideProps as IconProps,
} from "lucide-preact";

// Compact controls use square ends and reserve texture for enclosed faces.
function icon(path: string, face?: string) {
  return function Icon(props: JSX.IntrinsicElements["svg"]) {
    return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none"
      stroke="currentColor" stroke-width="1.6" stroke-linecap="square" {...props}>
      {face && <path d={face} fill="url(#nf-small)" stroke="none" />}
      <path d={path} />
    </svg>;
  };
}

export const ChevronDown = icon("M4 7l6 6 6-6");
export const ChevronLeft = icon("M13 4l-6 6 6 6");
export const ChevronRight = icon("M7 4l6 6-6 6");
export const ArrowLeft = icon("M9 3l-7 7 7 7M3 10h15");
export const RotateCcw = icon("M2 3v6h6M2 9a8 8 0 1 1 2 6");
export const Plus = icon("M10 2v16M2 10h16");
export const X = icon("M3 3l14 14M3 17 17 3");
export const Check = icon("M2 10l5 5L18 4");
export const Ellipsis = icon("M3 10h1m5 0h1m5 0h1");
export const List = icon("M3 4h1m4 0h9M3 10h1m4 0h9M3 16h1m4 0h9");
export const LayoutGrid = icon("M2 2h6v6H2zM12 2h6v6h-6zM2 12h6v6H2zM12 12h6v6h-6z", "M2 2h6v6H2zM12 12h6v6h-6z");
export const Copy = icon("M7 7h11v11H7zM3 13H2V2h11v1", "M7 7h11v11H7z");
export const Download = icon("M10 2v10M5 8l5 5 5-5M2 14v4h16v-4");
export const WrapText = icon("M2 4h16M2 10h13a3 3 0 0 1 0 6H9m2-3-3 3 3 3M2 16h2");
export const Search = icon("M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0ZM13 13l5 5", "M8 2a6 6 0 0 1 0 12Z");
export const Moon = icon("M9 2a8 8 0 1 0 9 10A8 8 0 0 1 9 2Z", "M9 2a8 8 0 1 0 9 10A8 8 0 0 1 9 2Z");
export const Sun = icon("M14 10a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM10 1v1m0 16v1M1 10h1m16 0h1M4 4l1 1m10 10 1 1M4 16l1-1M15 5l1-1", "M10 6a4 4 0 0 1 0 8Z");
