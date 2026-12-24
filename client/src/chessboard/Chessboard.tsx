import { memo } from "react";
import { ChessPiece } from "./ChessPiece";
import { createBoardCells } from "./boardModel";
import "./chessboard.css";

function joinClasses(...parts: Array<string | false>) {
  return parts.filter(Boolean).join(" ");
}

export const Chessboard = memo(function Chessboard({ fen, uci, flipped, onFlip, language }: {
  fen: string;
  uci: string;
  flipped: boolean;
  onFlip: () => void;
  language: "zh" | "en";
}) {
  const cells = createBoardCells(fen, flipped);
  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);

  const t = (zh: string, en: string) => language === "zh" ? zh : en;
  return <div className="board-shell">
    <div className="board-toolbar">
      <span>{flipped ? t("黑方视角", "Black's view") : t("白方视角", "White's view")}</span>
      <button className="flip-button" type="button" onClick={onFlip} aria-label={t("翻转棋盘", "Flip board")}><span aria-hidden="true">↻</span> {t("翻转", "Flip")}</button>
    </div>
    <div className="chessboard" aria-label={flipped ? t("当前棋盘局面，黑方视角", "Current board position, Black's view") : t("当前棋盘局面，白方视角", "Current board position, White's view")}>
      {cells.map((cell) => <div key={cell.square} className={joinClasses("board-square", cell.isDark ? "board-square--dark" : "board-square--light", (cell.square === from || cell.square === to) && "board-square--last-move")}>
        {cell.piece && <ChessPiece code={cell.piece} />}
        {cell.showFile && <small className="board-file-label">{cell.fileLabel}</small>}
        {cell.showRank && <small className="board-rank-label">{cell.rankLabel}</small>}
      </div>)}
    </div>
  </div>;
});
