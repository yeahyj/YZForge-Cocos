interface Sheet {
    name(value: string): void;
    cell(address: string): { formula(value: string): void; value(): unknown; value(value: string | null): void };
}
interface Workbook {
    sheet(index: number): Sheet;
    toFileAsync(path: string): Promise<void>;
}
export function fromFileAsync(path: string): Promise<Workbook>;
