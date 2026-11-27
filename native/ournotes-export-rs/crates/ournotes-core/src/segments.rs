//! Segment partitioning and exact microsecond ffconcat list builder.

use std::ops::Range;
use std::path::PathBuf;

/// Minimum frames per parallel segment.
pub const MIN_SEGMENT_FRAMES: u32 = 300;

/// Partition `range` into `min(jobs, frames / MIN_SEGMENT_FRAMES)` contiguous ranges.
pub fn split_segments(range: Range<u32>, jobs: u32) -> Vec<Range<u32>> {
    split_segments_with_min(range, jobs, MIN_SEGMENT_FRAMES)
}

/// Partition `range` into `min(jobs, frames / min_segment_frames)` contiguous ranges.
pub fn split_segments_with_min(
    range: Range<u32>,
    jobs: u32,
    min_segment_frames: u32,
) -> Vec<Range<u32>> {
    let frames = range.end.saturating_sub(range.start);
    let min_f = min_segment_frames.max(1);
    let n = jobs.clamp(1, (frames / min_f).max(1));
    let at = |i: u32| range.start + (u64::from(frames) * u64::from(i) / u64::from(n)) as u32;
    (0..n).map(|i| at(i)..at(i + 1)).collect()
}

/// Build an `ffconcat version 1.0` manifest with exact microsecond durations so cumulative
/// drift never exceeds 0.5 us.
pub fn build_concat_list(fps: u32, segment_entries: &[(PathBuf, u32)]) -> Vec<u8> {
    let fps_u64 = u64::from(fps.max(1));
    let micros = |frame: u64| (frame * 1_000_000 + fps_u64 / 2) / fps_u64;
    let mut list = b"ffconcat version 1.0\n".to_vec();
    let mut cursor: u64 = 0;
    for (file, frame_count) in segment_entries {
        let next = cursor + u64::from(*frame_count);
        let duration = micros(next).saturating_sub(micros(cursor));
        cursor = next;
        let path_str = file.to_string_lossy().replace('\\', "/");
        list.extend_from_slice(b"file '");
        for byte in path_str.as_bytes() {
            if *byte == b'\'' {
                list.extend_from_slice(b"'\\''");
            } else {
                list.push(*byte);
            }
        }
        list.extend_from_slice(
            format!(
                "'\nduration {}.{:06}\n",
                duration / 1_000_000,
                duration % 1_000_000
            )
            .as_bytes(),
        );
    }
    list
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_segments_balances_ranges() {
        assert_eq!(
            split_segments(3000..6600, 4),
            vec![3000..3900, 3900..4800, 4800..5700, 5700..6600]
        );
        assert_eq!(split_segments(0..599, 4), vec![0..599]);
        assert_eq!(split_segments(0..600, 4), vec![0..300, 300..600]);
    }

    #[test]
    fn concat_list_has_exact_microsecond_durations_at_30fps_and_60fps() {
        let entries = vec![
            (PathBuf::from("seg0.mp4"), 100),
            (PathBuf::from("seg1.mp4"), 100),
            (PathBuf::from("seg2.mp4"), 101),
        ];
        let text60 = String::from_utf8(build_concat_list(60, &entries)).unwrap();
        let durs60: Vec<&str> = text60
            .lines()
            .filter_map(|l| l.strip_prefix("duration "))
            .collect();
        assert_eq!(durs60, vec!["1.666667", "1.666666", "1.683334"]);

        let text30 = String::from_utf8(build_concat_list(30, &entries)).unwrap();
        let durs30: Vec<&str> = text30
            .lines()
            .filter_map(|l| l.strip_prefix("duration "))
            .collect();
        assert_eq!(durs30, vec!["3.333333", "3.333334", "3.366666"]);
    }
}
