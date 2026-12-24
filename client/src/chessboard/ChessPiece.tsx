import type { ReactNode } from "react";
import type { PieceCode } from "./boardModel";

type PieceKind = Lowercase<PieceCode>;

const PIECE_NAMES: Record<PieceKind, string> = {
  k: "king",
  q: "queen",
  r: "rook",
  b: "bishop",
  n: "knight",
  p: "pawn",
};

function Base({ children }: { children: ReactNode }) {
  return <>
    {children}
    <path d="M11.5 36.2h22l2.6 3.8H8.9l2.6-3.8Z" />
    <path d="M9.2 40h26.6v2.7H9.2z" />
  </>;
}

function PieceDrawing({ kind }: { kind: PieceKind }) {
  switch (kind) {
    case "p":
      return <Base><circle cx="22.5" cy="12.2" r="6.2" /><path d="M17.7 18.1h9.6c-.2 5 2.6 9.3 5.1 13.8H12.6c2.5-4.5 5.3-8.8 5.1-13.8Z" /><path d="M12.5 32h20v4.2h-20z" /></Base>;
    case "r":
      return <Base><path d="M10.3 6.4h5.4v5h4.1v-5h5.4v5h4.1v-5h5.4v9.3l-3.4 3.1H13.7l-3.4-3.1V6.4Z" /><path d="M15.1 18.8h14.8l1.7 14.4H13.4l1.7-14.4Z" /><path d="M12.2 33.2h20.6v3H12.2z" /></Base>;
    case "n":
      return <Base>
        {/* Staunton knight: a complete left-facing horse profile, with the
            arched neck and falling mane kept distinct at board size. */}
        <path d="M13.2 33.2c.5-4.6 2.5-8.8 6.1-12l-4.2-.8-4 1.8-3-3 3.7-4.4 6.5-3.2-1-5.7 5.1 4.2 3.5-5.2 1.8 7.9c2.8 1.3 4.8 3.2 5.9 5.7l3 .5-3.1 2.3 2.3 2.2-3.5 1.5 1.9 2.6-4.4.5c-.8 2.3-1.7 4.2-3 5.8H13.2Z" />
        <path className="piece-detail" d="M11 18.9c2.3.2 4.4-.1 6.3-.9m-7.4 1.5 5.2.9m2.7-7.3c2-.4 4.1-.1 5.8.8m6.1 1.2c1.3 3.7.9 8.2-1.4 12.1M16 24.5c2.3 1 4.5 2.9 5.8 5.7" />
        <circle className="piece-detail-fill" cx="19.5" cy="14.6" r="1.15" />
        <circle className="piece-detail-fill" cx="11.7" cy="17.2" r=".75" />
        <path d="M12.5 33.2h20v3h-20z" />
      </Base>;
    case "b":
      return <Base><path d="M22.5 5.1c5 4.3 7.7 7.9 7.7 11.2 0 3.1-1.7 5.8-4.4 7.2l4.5 9.7H14.7l4.5-9.7a8 8 0 0 1-4.4-7.2c0-3.3 2.7-6.9 7.7-11.2Z" /><path className="piece-detail" d="m25.6 10.3-6.4 9.4" /><path d="M13.1 33.2h18.8v3H13.1z" /></Base>;
    case "q":
      return <Base><circle cx="9.8" cy="9" r="2.3" /><circle cx="18.1" cy="6.3" r="2.3" /><circle cx="26.9" cy="6.3" r="2.3" /><circle cx="35.2" cy="9" r="2.3" /><path d="m10.7 11.1 4.6 18.2h14.4l4.6-18.2-7.5 8.1-4.3-10.8-4.3 10.8-7.5-8.1Z" /><path d="M14.4 29.3h16.2l1.5 4.3H12.9l1.5-4.3Z" /><path d="M12.3 33.6h20.4v2.6H12.3z" /></Base>;
    case "k":
      return <Base>
        {/* Tall Staunton king with a cross pattée crown, clear collar and
            the same stepped plinth used throughout the set. */}
        <path d="M20.6 2.8h3.8l-.5 4.1h4.2v3.7h-4.2l.5 4.2h-3.8l.5-4.2h-4.2V6.9h4.2l-.5-4.1Z" />
        <circle cx="22.5" cy="16.7" r="2.2" />
        <path d="M16.8 18.5h11.4l2.3 3.3-2.2 2.4H16.7l-2.2-2.4 2.3-3.3Z" />
        <path d="M18 24.2h9c-.4 3.1.8 6.1 3.5 9H14.5c2.7-2.9 3.9-5.9 3.5-9Z" />
        <path className="piece-detail" d="M16.7 24.2h11.6" />
        <path d="M12.5 33.2h20v3h-20z" />
      </Base>;
  }
}

export function ChessPiece({ code }: { code: PieceCode }) {
  const side = code === code.toUpperCase() ? "white" : "black";
  const kind = code.toLowerCase() as PieceKind;
  const name = PIECE_NAMES[kind];

  return <span className={`board-piece board-piece--${side} board-piece--${name}`} aria-hidden="true">
    <svg viewBox="0 0 45 45" focusable="false" role="presentation">
      <g className="piece-shape"><PieceDrawing kind={kind} /></g>
    </svg>
  </span>;
}
