// @topic line-offset-indexing
/// Returns the UTF-16 code-unit offset after each LF, starting with zero.
pub fn line_starts(text: &str) -> Vec<usize> {
    let mut starts = vec![0];
    for (index, unit) in text.encode_utf16().enumerate() {
        if unit == 10 {
            starts.push(index + 1);
        }
    }
    starts
}

// @topic line-offset-indexing
/// Finds the greatest line-start index whose offset does not exceed `offset`.
pub fn index_for_offset<T: Copy + Ord>(line_starts: &[T], offset: T) -> usize {
    let (mut low, mut high) = (0, line_starts.len().saturating_sub(1));
    while low < high {
        let mid = (low + high + 1) >> 1;
        if line_starts[mid] <= offset {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    low
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_line_starts_return_index_zero() {
        let line_starts: [usize; 0] = [];
        assert_eq!(index_for_offset(&line_starts, 0), 0);
    }
}
