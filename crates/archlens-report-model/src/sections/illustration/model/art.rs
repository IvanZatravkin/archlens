use super::{ArtLoader, Illustration, valid_png_name};
use crate::doc::ReportFileError;
use indexmap::IndexMap;

pub(in crate::sections) fn attach_art(
    value: &mut Illustration,
    load: &mut ArtLoader<'_>,
) -> Result<(), ReportFileError> {
    value.art.clear();
    let mut uses = IndexMap::<&str, usize>::new();
    for name in value
        .content
        .rows
        .iter()
        .flat_map(|row| &row.frames)
        .filter_map(|frame| frame.png.as_deref())
    {
        if !valid_png_name(name) {
            return Err(ReportFileError(format!(
                "Unsafe illustration PNG name: {name}"
            )));
        }
        *uses.entry(name).or_default() += 1;
    }

    let mut art = IndexMap::new();
    for (name, count) in uses {
        art.insert(name.to_owned(), load(name, count)?);
    }
    value.art = art;
    if let Err(error) = value.validate_art() {
        value.art.clear();
        return Err(error);
    }
    Ok(())
}

impl Illustration {
    /// Saved models enter HTML without going through the local file loader.
    pub fn validate_art(&self) -> Result<(), ReportFileError> {
        if self.content.rows.is_empty() {
            return Err(ReportFileError(
                "Illustration needs at least one row".into(),
            ));
        }
        for row in &self.content.rows {
            let min = match row.mode {
                super::IllustrationMode::Steps => 1,
                super::IllustrationMode::Compare => 2,
                super::IllustrationMode::Cards => 1,
            };
            if !(min..=4).contains(&row.frames.len()) {
                let items = if row.mode == super::IllustrationMode::Cards {
                    "items"
                } else {
                    "pictures"
                };
                return Err(ReportFileError(format!(
                    "Illustration row needs {min} to 4 {items}"
                )));
            }
            let all_with_art = row
                .frames
                .iter()
                .all(|frame| frame.png.is_some() && frame.alt.is_some());
            let all_without_art = row
                .frames
                .iter()
                .all(|frame| frame.png.is_none() && frame.alt.is_none());
            if row.mode == super::IllustrationMode::Cards && all_without_art {
                if row.crop.is_some() {
                    return Err(ReportFileError(
                        "Illustration crop requires card pictures".into(),
                    ));
                }
                continue;
            }
            if !all_with_art {
                return Err(ReportFileError(
                    "Illustration items need both PNG and alt text".into(),
                ));
            }
            let mut ratio = None;
            for frame in &row.frames {
                let name = frame.png.as_deref().expect("art presence was checked");
                let image = self
                    .image(name)
                    .ok_or_else(|| ReportFileError(format!("Missing illustration art: {name}")))?;
                if !valid_png_name(name)
                    || image.width == 0
                    || image.height == 0
                    || image.base64.is_empty()
                {
                    return Err(ReportFileError(format!("Invalid illustration PNG: {name}")));
                }
                if let Some([left, top, width, height]) = row.crop {
                    if width == 0
                        || height == 0
                        || left
                            .checked_add(width)
                            .is_none_or(|edge| edge > image.width)
                        || top
                            .checked_add(height)
                            .is_none_or(|edge| edge > image.height)
                    {
                        return Err(ReportFileError(format!(
                            "Illustration crop is outside PNG {name}"
                        )));
                    }
                } else if let Some((width, height)) = ratio {
                    if u64::from(image.width) * u64::from(height)
                        != u64::from(width) * u64::from(image.height)
                    {
                        return Err(ReportFileError(format!(
                            "PNG {name} has different proportions. Set a common crop or use equal proportions."
                        )));
                    }
                } else {
                    ratio = Some((image.width, image.height));
                }
            }
        }
        Ok(())
    }
}
