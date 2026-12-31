//! Pure-Rust, zero-CVE OOXML `.xlsx` workbook parser backed by `flate2` (`rust_backend`).
//!
//! Reads ZIP central directory entries, inflates `xl/sharedStrings.xml` and the first worksheet
//! (`xl/worksheets/sheet1.xml`), resolves shared strings & inline strings, and returns a
//! `ParsedTable` compatible with all Indian bank/gateway CSV adapters (zero external C libs).

use crate::csv_stream::{ParsedRow, ParsedTable, normalize_header_name};
use flate2::read::DeflateDecoder;
use std::collections::BTreeMap;
use std::io::Read;
use thiserror::Error;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum XlsxError {
    #[error("not a valid ZIP/XLSX archive: {0}")]
    InvalidZip(String),
    #[error("unsupported ZIP compression method {0} (only STORED=0 and DEFLATE=8 supported)")]
    UnsupportedCompression(u16),
    #[error("decompression failed for entry '{entry}': {detail}")]
    Decompress { entry: String, detail: String },
    #[error("worksheet XML not found in XLSX workbook")]
    MissingWorksheet,
}

/// Extracts all entries from a ZIP archive (supports STORED=0 and DEFLATE=8 via pure-Rust `flate2`).
pub fn extract_zip_entries(data: &[u8]) -> Result<BTreeMap<String, Vec<u8>>, XlsxError> {
    // Locate End of Central Directory (EOCD) signature 0x06054b50 from end of archive
    if data.len() < 22 {
        return Err(XlsxError::InvalidZip("archive smaller than EOCD".into()));
    }
    let search_start = data.len().saturating_sub(65_557);
    let mut eocd_pos = None;
    for i in (search_start..=data.len() - 22).rev() {
        if &data[i..i + 4] == b"PK\x05\x06" {
            eocd_pos = Some(i);
            break;
        }
    }
    let eocd = eocd_pos.ok_or_else(|| XlsxError::InvalidZip("missing EOCD signature".into()))?;
    let total_entries = u16::from_le_bytes([data[eocd + 10], data[eocd + 11]]) as usize;
    let cd_offset =
        u32::from_le_bytes([data[eocd + 16], data[eocd + 17], data[eocd + 18], data[eocd + 19]])
            as usize;

    let mut entries = BTreeMap::new();
    let mut pos = cd_offset;

    for _ in 0..total_entries {
        if pos + 46 > data.len() || &data[pos..pos + 4] != b"PK\x01\x02" {
            return Err(XlsxError::InvalidZip("corrupt central directory header".into()));
        }
        let method = u16::from_le_bytes([data[pos + 10], data[pos + 11]]);
        let comp_size = u32::from_le_bytes([
            data[pos + 20],
            data[pos + 21],
            data[pos + 22],
            data[pos + 23],
        ]) as usize;
        let name_len = u16::from_le_bytes([data[pos + 28], data[pos + 29]]) as usize;
        let extra_len = u16::from_le_bytes([data[pos + 30], data[pos + 31]]) as usize;
        let comment_len = u16::from_le_bytes([data[pos + 32], data[pos + 33]]) as usize;
        let local_offset = u32::from_le_bytes([
            data[pos + 42],
            data[pos + 43],
            data[pos + 44],
            data[pos + 45],
        ]) as usize;

        if pos + 46 + name_len > data.len() {
            return Err(XlsxError::InvalidZip("truncated entry name".into()));
        }
        let name = String::from_utf8_lossy(&data[pos + 46..pos + 46 + name_len]).to_string();
        pos += 46 + name_len + extra_len + comment_len;

        if name.ends_with('/') {
            continue;
        }
        if local_offset + 30 > data.len() || &data[local_offset..local_offset + 4] != b"PK\x03\x04" {
            return Err(XlsxError::InvalidZip("corrupt local file header".into()));
        }
        let l_name_len = u16::from_le_bytes([data[local_offset + 26], data[local_offset + 27]]) as usize;
        let l_extra_len = u16::from_le_bytes([data[local_offset + 28], data[local_offset + 29]]) as usize;
        let payload_start = local_offset + 30 + l_name_len + l_extra_len;
        let payload_end = payload_start.saturating_add(comp_size);
        if payload_end > data.len() {
            return Err(XlsxError::InvalidZip("truncated compressed payload".into()));
        }
        let raw_payload = &data[payload_start..payload_end];

        let decoded = match method {
            0 => raw_payload.to_vec(),
            8 => {
                let mut decoder = DeflateDecoder::new(raw_payload);
                let mut out = Vec::new();
                decoder.read_to_end(&mut out).map_err(|e| XlsxError::Decompress {
                    entry: name.clone(),
                    detail: e.to_string(),
                })?;
                out
            }
            other => return Err(XlsxError::UnsupportedCompression(other)),
        };
        entries.insert(name, decoded);
    }

    Ok(entries)
}

/// Parses an `.xlsx` workbook buffer into a `ParsedTable` (scanning up to 30 preamble rows).
pub fn parse_xlsx_bytes(data: &[u8]) -> Result<ParsedTable, XlsxError> {
    let entries = extract_zip_entries(data)?;
    let shared_strings = entries
        .get("xl/sharedStrings.xml")
        .map(|b| parse_shared_strings(&String::from_utf8_lossy(b)))
        .unwrap_or_default();

    let sheet_xml = entries
        .get("xl/worksheets/sheet1.xml")
        .or_else(|| {
            entries
                .iter()
                .find(|(k, _)| k.starts_with("xl/worksheets/sheet") && k.ends_with(".xml"))
                .map(|(_, v)| v)
        })
        .ok_or(XlsxError::MissingWorksheet)?;

    let raw_rows = parse_sheet_xml(&String::from_utf8_lossy(sheet_xml), &shared_strings);
    if raw_rows.is_empty() {
        return Ok(ParsedTable {
            header_row_index: 0,
            headers: Vec::new(),
            normalized_headers: Vec::new(),
            rows: Vec::new(),
        });
    }

    // Locate header row across first 30 rows using finance keyword scoring
    let keywords = [
        "order", "payment", "amount", "gross", "net", "fee", "tax", "utr", "date", "narration",
        "credit", "debit", "deposit", "withdrawal", "settlement", "gateway", "status", "rrn",
    ];
    let mut header_idx = 0usize;
    let mut best_score = 0usize;
    for (idx, row) in raw_rows.iter().take(30).enumerate() {
        let non_empty = row.iter().filter(|c| !c.trim().is_empty()).count();
        if non_empty < 3 {
            continue;
        }
        let mut score = non_empty;
        for c in row {
            let n = normalize_header_name(c);
            if keywords.iter().any(|k| n.contains(k)) {
                score += 10;
            }
        }
        if score > best_score {
            best_score = score;
            header_idx = idx;
        }
    }

    let headers = raw_rows[header_idx].clone();
    let normalized_headers: Vec<String> = headers.iter().map(|h| normalize_header_name(h)).collect();
    let mut rows = Vec::new();
    for (idx, values) in raw_rows.into_iter().enumerate().skip(header_idx + 1) {
        if values.iter().all(|v| v.trim().is_empty()) {
            continue;
        }
        rows.push(ParsedRow {
            line_number: (idx + 1) as u64,
            byte_offset: 0,
            values,
        });
    }

    Ok(ParsedTable {
        header_row_index: header_idx,
        headers,
        normalized_headers,
        rows,
    })
}

fn parse_shared_strings(xml: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(si_start) = rest.find("<si") {
        let after_si = &rest[si_start..];
        let Some(si_end) = after_si.find("</si>") else {
            break;
        };
        let block = &after_si[..si_end];
        let mut text = String::new();
        let mut t_cursor = block;
        while let Some(t_pos) = t_cursor.find("<t") {
            let after_t = &t_cursor[t_pos..];
            let Some(gt) = after_t.find('>') else { break };
            let inner = &after_t[gt + 1..];
            let Some(t_end) = inner.find("</t>") else { break };
            text.push_str(&unescape_xml(&inner[..t_end]));
            t_cursor = &inner[t_end + 4..];
        }
        out.push(text);
        rest = &after_si[si_end + 5..];
    }
    out
}

fn parse_sheet_xml(xml: &str, shared_strings: &[String]) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut cursor = xml;
    while let Some(r_pos) = cursor.find("<row") {
        let after_r = &cursor[r_pos..];
        let Some(r_gt) = after_r.find('>') else { break };
        if after_r[..r_gt].ends_with('/') {
            cursor = &after_r[r_gt + 1..];
            continue;
        }
        let body = &after_r[r_gt + 1..];
        let Some(r_end) = body.find("</row>") else { break };
        let row_block = &body[..r_end];
        let mut cells: Vec<String> = Vec::new();
        let mut c_cur = row_block;
        while let Some(c_pos) = c_cur.find("<c") {
            let after_c = &c_cur[c_pos..];
            // Ensure tag is `<c ` or `<c>`
            let next_ch = after_c.as_bytes().get(2).copied().unwrap_or(b' ');
            if next_ch != b' ' && next_ch != b'>' && next_ch != b'/' {
                c_cur = &after_c[2..];
                continue;
            }
            let Some(c_gt) = after_c.find('>') else { break };
            let attrs = &after_c[2..c_gt];
            let self_closing = attrs.ends_with('/');
            let col_idx = extract_attr(attrs, "r")
                .map(excel_col_index)
                .unwrap_or(cells.len());
            let cell_type = extract_attr(attrs, "t").unwrap_or("");

            let (cell_body, advance) = if self_closing {
                ("", c_gt + 1)
            } else {
                let inner = &after_c[c_gt + 1..];
                let Some(c_end) = inner.find("</c>") else { break };
                (&inner[..c_end], c_gt + 1 + c_end + 4)
            };

            let value = if cell_type == "s" {
                extract_tag_text(cell_body, "v")
                    .and_then(|s| s.trim().parse::<usize>().ok())
                    .and_then(|i| shared_strings.get(i).cloned())
                    .unwrap_or_default()
            } else if cell_type == "inlineStr" {
                extract_tag_text(cell_body, "t").unwrap_or_default()
            } else {
                extract_tag_text(cell_body, "v").unwrap_or_default()
            };

            while cells.len() <= col_idx {
                cells.push(String::new());
            }
            cells[col_idx] = value;
            c_cur = &after_c[advance..];
        }
        rows.push(cells);
        cursor = &body[r_end + 6..];
    }
    rows
}

fn excel_col_index(cell_ref: &str) -> usize {
    let mut col = 0usize;
    for b in cell_ref.bytes() {
        if b.is_ascii_alphabetic() {
            col = col * 26 + ((b.to_ascii_uppercase() - b'A') as usize + 1);
        } else {
            break;
        }
    }
    col.saturating_sub(1)
}

fn extract_attr<'a>(attrs: &'a str, name: &str) -> Option<&'a str> {
    let needle = format!("{name}=\"");
    let pos = attrs.find(&needle)?;
    let rest = &attrs[pos + needle.len()..];
    let end = rest.find('"')?;
    Some(&rest[..end])
}

fn extract_tag_text(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let pos = xml.find(&open)?;
    let after = &xml[pos..];
    let gt = after.find('>')?;
    let inner = &after[gt + 1..];
    let end = inner.find(&close)?;
    Some(unescape_xml(&inner[..end]))
}

pub fn unescape_xml(raw: &str) -> String {
    raw.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

/// Helper for tests and synthetic workbook generation: builds a valid STORED ZIP/XLSX archive.
pub fn build_minimal_xlsx_for_test(rows: &[Vec<&str>]) -> Vec<u8> {
    let mut sheet = String::from(
        r#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>"#,
    );
    for (r_idx, row) in rows.iter().enumerate() {
        sheet.push_str(&format!(r#"<row r="{}">"#, r_idx + 1));
        for (c_idx, val) in row.iter().enumerate() {
            let col_letter = (b'A' + (c_idx as u8)) as char;
            sheet.push_str(&format!(
                r#"<c r="{}{}" t="inlineStr"><is><t>{}</t></is></c>"#,
                col_letter,
                r_idx + 1,
                val
            ));
        }
        sheet.push_str("</row>");
    }
    sheet.push_str("</sheetData></worksheet>");

    let files: Vec<(&str, Vec<u8>)> = vec![("xl/worksheets/sheet1.xml", sheet.into_bytes())];
    pack_stored_zip(&files)
}

fn pack_stored_zip(files: &[(&str, Vec<u8>)]) -> Vec<u8> {
    let mut archive = Vec::new();
    let mut cd = Vec::new();
    for (name, data) in files {
        let local_offset = archive.len() as u32;
        let name_bytes = name.as_bytes();
        let len = data.len() as u32;
        // Local file header
        archive.extend_from_slice(b"PK\x03\x04");
        archive.extend_from_slice(&20u16.to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes()); // STORED
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(&0u32.to_le_bytes()); // crc unused by reader
        archive.extend_from_slice(&len.to_le_bytes());
        archive.extend_from_slice(&len.to_le_bytes());
        archive.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        archive.extend_from_slice(&0u16.to_le_bytes());
        archive.extend_from_slice(name_bytes);
        archive.extend_from_slice(data);

        // Central directory header
        cd.extend_from_slice(b"PK\x01\x02");
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&20u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&len.to_le_bytes());
        cd.extend_from_slice(&len.to_le_bytes());
        cd.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u16.to_le_bytes());
        cd.extend_from_slice(&0u32.to_le_bytes());
        cd.extend_from_slice(&local_offset.to_le_bytes());
        cd.extend_from_slice(name_bytes);
    }
    let cd_offset = archive.len() as u32;
    let cd_size = cd.len() as u32;
    archive.extend_from_slice(&cd);

    // EOCD
    archive.extend_from_slice(b"PK\x05\x06");
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive.extend_from_slice(&(files.len() as u16).to_le_bytes());
    archive.extend_from_slice(&(files.len() as u16).to_le_bytes());
    archive.extend_from_slice(&cd_size.to_le_bytes());
    archive.extend_from_slice(&cd_offset.to_le_bytes());
    archive.extend_from_slice(&0u16.to_le_bytes());
    archive
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_pure_rust_xlsx_with_bank_preamble() {
        let buf = build_minimal_xlsx_for_test(&[
            vec!["ICICI BANK CORPORATE STATEMENT"],
            vec!["Date", "Narration", "Deposit", "UTR"],
            vec!["15/06/2026", "PHONEPE SETTLEMENT", "25000.00", "PPEUTR26061501"],
        ]);
        let tbl = parse_xlsx_bytes(&buf).unwrap();
        assert_eq!(tbl.header_row_index, 1);
        assert_eq!(tbl.rows.len(), 1);
        assert_eq!(tbl.rows[0].values[3], "PPEUTR26061501");
    }
}
