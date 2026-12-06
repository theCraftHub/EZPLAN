import { describe, expect, it } from "vitest";
import { parsePeople, readAmount, roleFromText, wageProblem } from "../src/people";

describe("parsePeople", () => {
  it("reads plain lines in the common shapes and skips lines without an address", () => {
    const r = parsePeople("Ivan Petrov <ivan@northfield.com>\nmei@northfield.com\n\nOmar Haddad, OMAR@northfield.com\nnot a person\n");
    expect(r.columns).toBeNull();
    expect(r.rows).toEqual([
      { line: 1, email: "ivan@northfield.com", name: "Ivan Petrov" },
      { line: 2, email: "mei@northfield.com" },
      { line: 4, email: "omar@northfield.com", name: "Omar Haddad" },
    ]);
    expect(r.skipped).toEqual([{ line: 5, text: "not a person" }]);
  });

  it("matches CSV columns by header name, in any order, with quotes and first/last names", () => {
    const csv = 'Department,Work Email,First name,Last name,Role\r\nField Ops,ana@northfield.com,Ana,Lima,Manager\r\n"Office, North",jun@northfield.com,Jun,Watanabe,Admin\r\nIT,ravi@northfield.com,"Ravi ""R""",Shah,Wizard\r\n';
    const r = parsePeople(csv);
    expect(r.columns).toEqual({ department: "Department", email: "Work Email", first: "First name", last: "Last name", role: "Role" });
    expect(r.rows).toEqual([
      { line: 2, email: "ana@northfield.com", name: "Ana Lima", department: "Field Ops", role: "dept_admin" },
      { line: 3, email: "jun@northfield.com", name: "Jun Watanabe", department: "Office, North", role: "admin" },
      { line: 4, email: "ravi@northfield.com", name: 'Ravi "R" Shah', department: "IT", roleText: "Wizard" },
    ]);
  });

  it("handles semicolons and tabs (spreadsheet exports), a byte-order mark, and rows missing an address", () => {
    const semi = parsePeople("﻿Name;E-mail;Team\nIvan Petrov;ivan@northfield.com;IT\nNo Address;;Sales\n");
    expect(semi.rows).toEqual([{ line: 2, email: "ivan@northfield.com", name: "Ivan Petrov", department: "IT" }]);
    expect(semi.skipped).toEqual([{ line: 3, text: "No Address; ; Sales" }]);
    const tabs = parsePeople("Full name\tEmail\tWorkspace\nMei Chen\tmei@northfield.com\tEstimating\n");
    expect(tabs.rows).toEqual([{ line: 2, email: "mei@northfield.com", name: "Mei Chen", workspace: "Estimating" }]);
  });

  it("reads name, address, department and role from plain comma lines", () => {
    expect(parsePeople("Ana Lima, ana@northfield.com, Field Ops, admin").rows).toEqual([{ line: 1, email: "ana@northfield.com", name: "Ana Lima", department: "Field Ops", role: "admin" }]);
  });

  it("understands role words", () => {
    expect(roleFromText(" Department  Admin ")).toBe("dept_admin");
    expect(roleFromText("Editor")).toBe("member");
    for (const w of ["Finance admin", "finance", " PAYROLL "]) expect(roleFromText(w)).toBe("finance_admin");
    expect(roleFromText("Super  Admin")).toBe("super_admin");
    expect(roleFromText("Security admin")).toBe("security_admin");
    expect(roleFromText("PMO")).toBe("pmo");
    expect(parsePeople("Email,Role\nfay@northfield.com,Payroll\nsam@northfield.com,PMO").rows).toEqual([
      { line: 2, email: "fay@northfield.com", role: "finance_admin" },
      { line: 3, email: "sam@northfield.com", role: "pmo" },
    ]);
    expect(roleFromText("contractor")).toBe("guest");
    expect(roleFromText("boss")).toBeNull();
  });
});

describe("parsePeople: wage and salary columns", () => {
  it("reads hourly wage columns under each synonym", () => {
    for (const h of ["Wage", "Hourly rate", "Rate", "Pay rate", "Hourly wage", "hourly_rate", "Hourly rate (USD)"]) {
      const r = parsePeople(`Email,${h}\nana@northfield.com,42.5\nbo@northfield.com,"$1,250.75"\ncy@northfield.com,\n`);
      expect([h, r.columns?.wage]).toEqual([h, h]);
      expect(r.rows).toEqual([
        { line: 2, email: "ana@northfield.com", hourlyRate: 42.5 },
        { line: 3, email: "bo@northfield.com", hourlyRate: 1250.75 },
        { line: 4, email: "cy@northfield.com" },
      ]);
    }
  });

  it("converts annual salaries with the company's standard week (hours x 52), rounded to cents", () => {
    for (const h of ["Salary", "Annual salary", "Yearly salary"]) {
      const r = parsePeople(`Email;${h}\nana@northfield.com;52000\nbo@northfield.com;€ 61.000\n`, { hoursPerWeek: 40 });
      expect([h, r.columns?.salary]).toEqual([h, h]);
      expect(r.rows).toEqual([{ line: 2, email: "ana@northfield.com", hourlyRate: 25 }, { line: 3, email: "bo@northfield.com", hourlyRate: 29.33 }]);
    }
    expect(parsePeople("Email,Salary\nana@northfield.com,50000", { hoursPerWeek: 37.5 }).rows[0]!.hourlyRate).toBe(25.64);
    // Without a week given, the standard 40 hours.
    expect(parsePeople("Email,Salary\nana@northfield.com,52000").rows[0]!.hourlyRate).toBe(25);
    // An hourly column wins over a salary one when both have a value.
    expect(parsePeople("Email,Salary,Wage\nana@northfield.com,52000,30\nbo@northfield.com,52000,\n").rows.map((r) => r.hourlyRate)).toEqual([30, 25]);
  });

  it("keeps an unreadable or out-of-range cell as written, without a rate (a row problem, not a crash)", () => {
    const r = parsePeople("Email,Wage\nana@northfield.com,lots\nbo@northfield.com,-5\ncy@northfield.com,100001\ndi@northfield.com,100000\nel@northfield.com,0\nfa@northfield.com,\"12,50\"\n");
    expect(r.rows).toEqual([
      { line: 2, email: "ana@northfield.com", wageText: "lots" },
      { line: 3, email: "bo@northfield.com", wageText: "-5" },
      { line: 4, email: "cy@northfield.com", wageText: "100001" },
      { line: 5, email: "di@northfield.com", hourlyRate: 100000 },
      { line: 6, email: "el@northfield.com", hourlyRate: 0 },
      { line: 7, email: "fa@northfield.com", hourlyRate: 12.5 },
    ]);
    expect(parsePeople("Email,Salary\nana@northfield.com,999999999\n").rows[0]).toEqual({ line: 2, email: "ana@northfield.com", wageText: "999999999" });
  });

  it("1,000 rows keep every rate", () => {
    const csv = ["Email,Name,Hourly rate", ...Array.from({ length: 1000 }, (_, i) => `p${i}@northfield.com,Person ${i},${(i % 90) + 10}.25`)].join("\n");
    const r = parsePeople(csv);
    expect(r.rows).toHaveLength(1000);
    expect(r.rows.every((row, i) => row.hourlyRate === (i % 90) + 10.25)).toBe(true);
  });
});

describe("readAmount: thousands, millions and ambiguous hourly amounts", () => {
  it("k and m multiply (with or without a space, after currency signs or codes); other letters after the number are unreadable", () => {
    const salary = (cell: string) => parsePeople(`Email,Salary\nana@northfield.com,"${cell}"`, { hoursPerWeek: 40 }).rows[0]!;
    expect(salary("52k")).toMatchObject({ hourlyRate: 25 });
    expect(salary("52 K")).toMatchObject({ hourlyRate: 25 });
    expect(salary("USD 52k")).toMatchObject({ hourlyRate: 25 });
    expect(salary("1.2m")).toMatchObject({ hourlyRate: 576.92 });
    expect(salary("€52.000")).toMatchObject({ hourlyRate: 25 });
    expect(salary("52,000")).toMatchObject({ hourlyRate: 25 });
    expect(salary("52.000 €")).toMatchObject({ hourlyRate: 25 });
    // "/yr" and other words aren't guessed at: the row says what to fix.
    for (const bad of ["52k/yr", "52 EUR", "abc", "52kk", "45 per hour"]) expect([bad, salary(bad)]).toEqual([bad, { line: 2, email: "ana@northfield.com", wageText: bad }]);
    expect(parsePeople('Email,Wage\nana@northfield.com,"$1.5k"').rows[0]!.hourlyRate).toBe(1500);
    expect(readAmount("$1.5k")).toBe(1500);
    expect(readAmount("52k")).toBe(52_000);
    expect(readAmount("abc")).toBeNull();
  });

  it("an hourly 12.345 is ambiguous (a row problem saying how to write it); salaries and several groups read thousands", () => {
    const wage = (cell: string) => parsePeople(`Email,Wage\nana@northfield.com,"${cell}"`).rows[0]!;
    expect(wage("12.345")).toEqual({ line: 2, email: "ana@northfield.com", wageText: "12.345" });
    expect(wageProblem("12.345")).toBe("Write this as 12.35 or 12345.");
    expect(wageProblem("$ 1.250")).toBe("Write this as 1.25 or 1250.");
    expect(wageProblem("lots")).toBe("Wage “lots” isn't an hourly rate from 0 to 100,000.");
    expect(wage("12.34")).toMatchObject({ hourlyRate: 12.34 });
    expect(wage("12,345")).toMatchObject({ hourlyRate: 12345 });
    expect(wage("12.345,50")).toMatchObject({ hourlyRate: 12345.5 });
    expect(readAmount("1.234.567", { hourly: true })).toBe(1_234_567);
    expect(parsePeople('Email,Salary\nana@northfield.com,"52.000"').rows[0]!.hourlyRate).toBe(25);
  });
});
