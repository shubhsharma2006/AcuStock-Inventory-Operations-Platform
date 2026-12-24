export interface ThermalReceiptLine {
  name: string;
  batchNumber: string;
  baseUnitsDeducted: number;
  lineTotalPaise: number;
}

export interface ThermalReceiptInput {
  storeName?: string;
  gstin?: string;
  invoiceNumber: string;
  invoiceDate?: string;
  patientName?: string;
  doctorName?: string;
  items: ThermalReceiptLine[];
  totalsPaise?: {
    taxablePaise: number;
    totalTaxPaise: number;
    grandTotalPaise: number;
  };
  paymentBreakdown?: Array<{ method: string; amountPaise: number }>;
  isOfflineProvisional?: boolean;
  openCashDrawer?: boolean;
  paperWidth?: 80 | 58;
}

const ESC = 0x1b;
const GS = 0x1d;
const LF = 0x0a;

function encodeAscii(text: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes.push(code >= 32 && code <= 126 ? code : 0x20);
  }
  bytes.push(LF);
  return bytes;
}

function padLine(left: string, right: string, width: number): string {
  const r = right.slice(0, width);
  const maxLeft = Math.max(1, width - r.length - 1);
  const l = left.slice(0, maxLeft);
  const spaces = Math.max(1, width - l.length - r.length);
  return `${l}${" ".repeat(spaces)}${r}`;
}

function formatRs(paise: number): string {
  return `Rs.${(paise / 100).toFixed(2)}`;
}

export function buildEscPosReceiptBytes(receipt: ThermalReceiptInput): Uint8Array {
  const cols = receipt.paperWidth === 58 ? 32 : 48;
  const divider = "-".repeat(cols);
  const out: number[] = [];

  // Initialize printer
  out.push(ESC, 0x40);
  // Center align header
  out.push(ESC, 0x61, 0x01);
  // Emphasized on
  out.push(ESC, 0x45, 0x01);
  out.push(...encodeAscii(receipt.storeName || "ACUSTOCK PHARMACY"));
  out.push(ESC, 0x45, 0x00);
  if (receipt.gstin) out.push(...encodeAscii(`GSTIN: ${receipt.gstin}`));
  if (receipt.isOfflineProvisional) out.push(...encodeAscii("** OFFLINE PROVISIONAL RECEIPT **"));

  // Left align body
  out.push(ESC, 0x61, 0x00);
  out.push(...encodeAscii(divider));
  out.push(...encodeAscii(padLine(`Bill: ${receipt.invoiceNumber}`, (receipt.invoiceDate || "").slice(0, 10), cols)));
  if (receipt.patientName) out.push(...encodeAscii(`Patient: ${receipt.patientName}`));
  if (receipt.doctorName) out.push(...encodeAscii(`Doctor: ${receipt.doctorName}`));
  out.push(...encodeAscii(divider));

  for (const item of receipt.items) {
    out.push(...encodeAscii(item.name.slice(0, cols)));
    out.push(...encodeAscii(padLine(`  Batch ${item.batchNumber} x${item.baseUnitsDeducted}`, formatRs(item.lineTotalPaise), cols)));
  }

  out.push(...encodeAscii(divider));
  if (receipt.totalsPaise) {
    out.push(...encodeAscii(padLine("Taxable", formatRs(receipt.totalsPaise.taxablePaise), cols)));
    out.push(...encodeAscii(padLine("GST", formatRs(receipt.totalsPaise.totalTaxPaise), cols)));
    out.push(ESC, 0x45, 0x01);
    out.push(...encodeAscii(padLine("GRAND TOTAL", formatRs(receipt.totalsPaise.grandTotalPaise), cols)));
    out.push(ESC, 0x45, 0x00);
  }
  if (receipt.paymentBreakdown?.length) {
    for (const p of receipt.paymentBreakdown) {
      out.push(...encodeAscii(padLine(`Paid (${p.method})`, formatRs(p.amountPaise), cols)));
    }
  }
  out.push(...encodeAscii(divider));
  out.push(ESC, 0x61, 0x01);
  out.push(...encodeAscii("Thank you for your visit!"));
  out.push(LF, LF, LF);

  // Full cut (GS V 0)
  out.push(GS, 0x56, 0x00);
  // Optional cash drawer kick (ESC p 0 25 250)
  if (receipt.openCashDrawer) {
    out.push(ESC, 0x70, 0x00, 0x19, 0xfa);
  }

  return new Uint8Array(out);
}

type SerialPortLike = {
  open: (options: { baudRate: number }) => Promise<void>;
  close: () => Promise<void>;
  writable?: WritableStream<Uint8Array>;
};

let activeSerialPort: SerialPortLike | null = null;

export function hasWebSerialSupport(): boolean {
  return typeof navigator !== "undefined" && "serial" in navigator;
}

export function isThermalPrinterPaired(): boolean {
  return activeSerialPort !== null;
}

export async function pairSerialThermalPrinter(): Promise<boolean> {
  if (!hasWebSerialSupport()) return false;
  const serial = (navigator as unknown as { serial: { requestPort: () => Promise<SerialPortLike> } }).serial;
  const port = await serial.requestPort();
  await port.open({ baudRate: 9600 });
  activeSerialPort = port;
  return true;
}

export async function printEscPosReceipt(receipt: ThermalReceiptInput): Promise<"serial" | "fallback"> {
  if (!activeSerialPort || !activeSerialPort.writable) {
    return "fallback";
  }
  const writer = activeSerialPort.writable.getWriter();
  try {
    await writer.write(buildEscPosReceiptBytes(receipt));
    return "serial";
  } finally {
    writer.releaseLock();
  }
}
