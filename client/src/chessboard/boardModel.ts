export type PieceCode = "K" | "Q" | "R" | "B" | "N" | "P" | "k" | "q" | "r" | "b" | "n" | "p";

export type BoardCell = {
  index: number;
  square: string;
  piece: PieceCode | null;
  isDark: boolean;
  showFile: boolean;
  showRank: boolean;
  fileLabel: string;
  rankLabel: string;
};

const FILES = "abcdefgh";
const PIECE_CODES = new Set<string>(["K", "Q", "R", "B", "N", "P", "k", "q", "r", "b", "n", "p"]);

function isPieceCode(value: string): value is PieceCode {
  return PIECE_CODES.has(value);
}

export function parseFenBoard(fen: string): Array<PieceCode | null> {
  const placement = fen.split(" ")[0] ?? "8/8/8/8/8/8/8/8";
  const cells: Array<PieceCode | null> = [];

  for (const row of placement.split("/").slice(0, 8)) {
    for (const token of row) {
      const emptyCount = Number(token);
      if (Number.isInteger(emptyCount) && emptyCount >= 1 && emptyCount <= 8) {
        cells.push(...Array<null>(emptyCount).fill(null));
      } else if (isPieceCode(token)) {
        cells.push(token);
      }
    }
  }

  return Array.from({ length: 64 }, (_, index) => cells[index] ?? null);
}

export function createBoardCells(fen: string, flipped: boolean): BoardCell[] {
  const pieces = parseFenBoard(fen);
  return Array.from({ length: 64 }, (_, visibleIndex) => {
    const index = flipped ? 63 - visibleIndex : visibleIndex;
    const fileIndex = index % 8;
    const rankIndex = Math.floor(index / 8);
    const fileLabel = FILES[fileIndex] ?? "";
    const rankLabel = String(8 - rankIndex);

    return {
      index,
      square: `${fileLabel}${rankLabel}`,
      piece: pieces[index] ?? null,
      isDark: (fileIndex + rankIndex) % 2 === 1,
      showFile: flipped ? rankIndex === 0 : rankIndex === 7,
      showRank: flipped ? fileIndex === 7 : fileIndex === 0,
      fileLabel,
      rankLabel,
    };
  });
}
