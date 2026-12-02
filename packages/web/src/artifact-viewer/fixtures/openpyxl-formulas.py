# Writes openpyxl-formulas.xlsx: openpyxl saves formulas with no cached result. Run with openpyxl 3.1.
import pathlib
import openpyxl

book = openpyxl.Workbook()
sheet = book.active
sheet.title = 'Totals'
sheet.append(['Item', 'Qty', 'Price', 'Label'])
sheet.append(['a', 1, 2.5, '=A2&"-x"'])
sheet.append(['b', 2, 3, '="<b>"&A3&"</b>"'])
sheet.append(['c', 3, 4, None])
sheet.append(['Total', '=SUM(B2:B4)', '=SUMPRODUCT(B2:B4,C2:C4)', None])
book.save(pathlib.Path(__file__).with_suffix('.xlsx'))
