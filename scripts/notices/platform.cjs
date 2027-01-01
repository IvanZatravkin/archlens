const RESVG_SOURCE = 'git@github.com:yisibl/resvg-js.git';
const TYPESCRIPT_SOURCE = 'https://github.com/microsoft/TypeScript.git';

// Pinned metadata for optional platform packages absent from a single-host pnpm store.
const PLATFORM_OPTIONAL_METADATA = {
    '@resvg/resvg-js-android-arm-eabi@2.6.2': {
        integrity: 'sha512-FrJibrAk6v29eabIPgcTUMPXiEz8ssrAk7TXxsiZzww9UTQ1Z5KAbFJs+Z0Ez+VZTYgnE5IQJqBcoSiMebtPHA==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-android-arm64@2.6.2': {
        integrity: 'sha512-VcOKezEhm2VqzXpcIJoITuvUS/fcjIw5NA/w3tjzWyzmvoCdd+QXIqy3FBGulWdClvp4g+IfUemigrkLThSjAQ==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-darwin-arm64@2.6.2': {
        integrity: 'sha512-nmok2LnAd6nLUKI16aEB9ydMC6Lidiiq2m1nEBDR1LaaP7FGs4AJ90qDraxX+CWlVuRlvNjyYJTNv8qFjtL9+A==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-darwin-x64@2.6.2': {
        integrity: 'sha512-GInyZLjgWDfsVT6+SHxQVRwNzV0AuA1uqGsOAW+0th56J7Nh6bHHKXHBWzUrihxMetcFDmQMAX1tZ1fZDYSRsw==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-linux-arm-gnueabihf@2.6.2': {
        integrity: 'sha512-YIV3u/R9zJbpqTTNwTZM5/ocWetDKGsro0SWp70eGEM9eV2MerWyBRZnQIgzU3YBnSBQ1RcxRZvY/UxwESfZIw==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-linux-arm64-gnu@2.6.2': {
        integrity: 'sha512-zc2BlJSim7YR4FZDQ8OUoJg5holYzdiYMeobb9pJuGDidGL9KZUv7SbiD4E8oZogtYY42UZEap7dqkkYuA91pg==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-linux-arm64-musl@2.6.2': {
        integrity: 'sha512-3h3dLPWNgSsD4lQBJPb4f+kvdOSJHa5PjTYVsWHxLUzH4IFTJUAnmuWpw4KqyQ3NA5QCyhw4TWgxk3jRkQxEKg==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-linux-x64-gnu@2.6.2': {
        integrity: 'sha512-IVUe+ckIerA7xMZ50duAZzwf1U7khQe2E0QpUxu5MBJNao5RqC0zwV/Zm965vw6D3gGFUl7j4m+oJjubBVoftw==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-linux-x64-musl@2.6.2': {
        integrity: 'sha512-UOf83vqTzoYQO9SZ0fPl2ZIFtNIz/Rr/y+7X8XRX1ZnBYsQ/tTb+cj9TE+KHOdmlTFBxhYzVkP2lRByCzqi4jQ==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-win32-arm64-msvc@2.6.2': {
        integrity: 'sha512-7C/RSgCa+7vqZ7qAbItfiaAWhyRSoD4l4BQAbVDqRRsRgY+S+hgS3in0Rxr7IorKUpGE69X48q6/nOAuTJQxeQ==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-win32-ia32-msvc@2.6.2': {
        integrity: 'sha512-har4aPAlvjnLcil40AC77YDIk6loMawuJwFINEM7n0pZviwMkMvjb2W5ZirsNOZY4aDbo5tLx0wNMREp5Brk+w==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@resvg/resvg-js-win32-x64-msvc@2.6.2': {
        integrity: 'sha512-ZXtYhtUr5SSaBrUDq7DiyjOFJqBVL/dOBN7N/qmi/pO0IgiWW/f/ue3nbvu9joWE5aAKDoIzy/CxsY0suwGosQ==',
        license: ['MPL-2.0'],
        source: RESVG_SOURCE,
    },
    '@typescript/typescript-aix-ppc64@7.1.0-beta': {
        integrity: 'sha512-DXDG+jIWxBHGdoO70tcHON33rCnSzsEZj9P13oyf/r/KEGIo6awsdSNVNjAw0uMwEpqRu75IrgCcW58YcVkZHg==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-android-arm64@7.1.0-beta': {
        integrity: 'sha512-UZx6PxoQavuvaVTrSf3aw0Oy/J/uJpRylipA0kzc038jMvZXh0UtE8vnQp20FqtdgD5bhXZ0aJrRJyoTSUO58Q==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-darwin-arm64@7.1.0-beta': {
        integrity: 'sha512-q7mxblcyX0E7hXsY4k+Q6KWKK5mGmfVq+BDesdTgRVgjodk27aIxER77Zyj9+TgSTlCje8F7+JM6f6hl2BuNdw==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-darwin-x64@7.1.0-beta': {
        integrity: 'sha512-D5EYqG5Wm/guw9+0j8+Mn1Jbr/gfS/VtFTuoH8PJtFbcqeDaQGMulc7SW8q51QG6Y3wGOGX3nbsTOw6fIKWWAA==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-freebsd-arm64@7.1.0-beta': {
        integrity: 'sha512-9A0XX0tcnH9qPdolSKKzSjTb93dlB0UEcAJbHYEsrFX2fkFNSum9+dvkQQJ9vLc+7vxHetDPujq9Qe6wx+Xhow==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-freebsd-x64@7.1.0-beta': {
        integrity: 'sha512-EDf/dBHfY0TxX3NmUTek0hbffeyZlh3+ls6WQW3ICB8vYxwYLFnzg7wkgEUvl9eRlpiJ/nmc2S8arPMzINJ7rg==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-arm@7.1.0-beta': {
        integrity: 'sha512-AvN9HmzOQh46G4312ooSgMHhbB7DtnLwg8D9mo324X49B7weMwtJrBG1MxT9IyI8kzDd7YRtW+1hWGun7WG7Qw==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-arm64@7.1.0-beta': {
        integrity: 'sha512-hNqQBgQ5b5oGqN76QqbAU6CwYhJZ6iOcWc2kPTUs2OentgpxZktETziH6KIyRFJPaiBncognwn2ZLu3DNhHiWw==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-loong64@7.1.0-beta': {
        integrity: 'sha512-xbUustlBrFflt2pNEyG5ye+d4WGPc/rfr2xK29MXeobPSw297JqwuKRrvbKM5o3fE/eUM/c+urVm6jQ3IaMVTw==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-mips64el@7.1.0-beta': {
        integrity: 'sha512-fS4/G7/0bXZ3NSq3nBMAXyg65I3tO4S7j08VNQ2g1aNC/qq79gE7Qne1BNjVsjMFfHBVBFjQYoTQCjmVU2iFlg==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-ppc64@7.1.0-beta': {
        integrity: 'sha512-0upCCxYPX8X6gOwkvfv+Ee7/ufyy7k97mTrGE0e5BxLlnUEa+w+rtgnv2dsKcxFdwdeZYVlZKCqgN/xCBV08+A==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-riscv64@7.1.0-beta': {
        integrity: 'sha512-0jKU9YRgOPRgiy5V/UWv37kB53PaTpIbwGCbbOMUPPAkrjVRNOIAJaz7Wa7s3H7mdDebX1LopUEPEJR+7Xa7zg==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-s390x@7.1.0-beta': {
        integrity: 'sha512-j+d04s2kxaPQh6DLPb01sknAQfzsrdSZy15jBRHyLEZoaaQ19dVjbFRlkNVvYwUG7ZdP8+y5b/7RmPxdtHUKdQ==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-x64@7.1.0-beta': {
        integrity: 'sha512-kcD51ihf+pnI5KT4uQQYG04OpwznaZYBlIQhDhl8fflFd27NktxXsUeguxZyvUMyWfum7IF2bBS6Jv7ox0AgFQ==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-netbsd-arm64@7.1.0-beta': {
        integrity: 'sha512-8W85YyoGK+rgGoSU9jJQUpELbrKcZcbdJk2jPNQ6UKDKI7ryPlPFTrV2jCE5RQuv4Tt96hMDTc33s4YfRrLFBA==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-netbsd-x64@7.1.0-beta': {
        integrity: 'sha512-iGsTE0ve2PG0AcyZinwAR0LnGEZhu/y4dceS0hZsYCaKdYETvQtvtlNWlmYKempsBr6C7Il7dMXHVk+VFm9u0g==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-openbsd-arm64@7.1.0-beta': {
        integrity: 'sha512-Z2FERdHB9fAKI+KGqdWn04O7uNlnB+VYiEm6INE1aZuzzLNd3KBqQ6IpKUJF2ny4GigGU6nVu75XD9tAUODPng==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-openbsd-x64@7.1.0-beta': {
        integrity: 'sha512-NVG3qeyCq/rJEOhaRjR3LsWgjrjo5vJW25omVLeHAVnpKIG4pE4cenwwKGR06DiJ1s0QTOymcJeKXMEpsiNBVg==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-sunos-x64@7.1.0-beta': {
        integrity: 'sha512-ovAdoWXEn2B5/fyWG69pLU3FWmQwPWOjQV5TFbcxtpnOv+R3g8ySGHl1NYRq7Lb/GYdFDvaGcZ+SiU7iKuiMsA==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-win32-arm64@7.1.0-beta': {
        integrity: 'sha512-lJbo71IEOfL7ZZIZnArRaOLqjn9BAfoSzyUQn0aSjfSpDZL4ru0afUsdBfo6PQEjD6ssdmi0n/RwaPADX6bsvQ==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-win32-x64@7.1.0-beta': {
        integrity: 'sha512-UKcHvbybY2tDTvFW2b1vwiAvDlIRooo69lh8CXWVhOQejcvpM5+IgbiFW9EIwR5Wi5X/v+BdN7gdWbigBuJ3rw==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-aix-ppc64@7.1.2': {
        integrity: 'sha512-YsNgZa+GznqU44qLeZgixR7cwSCJO9WHuI0bf7CtPV8Z1knfzy5kIU/I+P5b4BLtNNLyz6OAbDHLzCFN+jJLpg==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-android-arm64@7.1.2': {
        integrity: 'sha512-n2PyVOnlJtU4vqVxi2U3DknIcKjuGwGgXBiOjo3UOmF2isK3a14iZGTeNBjUZSGcmaU2t8OBuEXOtq3oPv5Iqw==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-darwin-arm64@7.1.2': {
        integrity: 'sha512-ROVgh8dtipoZEPF/9iT0KXjmSYYqEvJkE0lZ04hCOXuJM7aaZk/cqorkjTTxTg5flNNmgTkinIMKLso7xsqQAA==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-darwin-x64@7.1.2': {
        integrity: 'sha512-M6lYqP/RRk/R7qhC1/1w529Ta9j+xPmPC07VVqJffPRDcSeV6gapFu3z6kpjv8pt5D3ukjjonG7OZ+6laa4A9Q==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-freebsd-arm64@7.1.2': {
        integrity: 'sha512-HwXqnoIqGZw5Tqkg6rErOfs2LSsvQDJ1+QwoPVVVlS5UI9mUIc0/h+yAO6guvSn4gg9RqfcvxP2kcIIV4CxGGw==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-freebsd-x64@7.1.2': {
        integrity: 'sha512-rrb0b6dPAgqvLCu6/dz7+urwmnikpWlbo7f75GjZTL1yZzM0KTiDH3o+2uKorWW0U2+EoUHnzDxMKKWOFXB/0A==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-arm64@7.1.2': {
        integrity: 'sha512-zq0kYEeJC23DfgGqh8muxOJEAhNxbWpsHpjz1iSex7sO7mX5tGZsLPmIGQO7IkJPQYNLxSQRX4FHpvH094uT1w==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-arm@7.1.2': {
        integrity: 'sha512-FyanH4+/SarhqHEKDgTEObfKxoIWAlyMCwU37gAoZY9S3Fz6IOttqXQzL4QWac2hGZglbLw8RWyNiDcU9gGO0Q==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-loong64@7.1.2': {
        integrity: 'sha512-0KSGwfqibTsLMvWZ7Y7jqZNeGYLpi8ckcbW9Ucm9/nuyIrbo305TcQcpDw0Cr+Mq5+LNnCLyYBjAsqtOb9q13w==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-mips64el@7.1.2': {
        integrity: 'sha512-XOOBsphHfdsTli6N7YE7NjkEVimdEABnlM1uebgI7nkmPJfJNjWcx9+y90UnKL/vY6w84XriVtClZySTb4VUTQ==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-ppc64@7.1.2': {
        integrity: 'sha512-39qp4v0NxL4XMmTpFks6IMSgsDmJnXKXCF7X/QQav3saRdETDIqd2CVN+z3zr/h9xywlwSt3/d+Wf7lmcn3Yow==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-riscv64@7.1.2': {
        integrity: 'sha512-DLoZiLLG20x0PijSJ6dNzxrrzyTNRSzxg5tJQitP1kUp7noNuaZgVR2LGBnv0/wZQzvTNJZZ1JY5Accsu5GLXQ==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-s390x@7.1.2': {
        integrity: 'sha512-QM2qw0r6ipAknjGP+MAudLz8A6AWOy+Omy0MI7sFGRfP4XqcHOStZLS4IQa24wyfB6IilEo0jBnEcBpmIcRwyQ==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-linux-x64@7.1.2': {
        integrity: 'sha512-LSv/JtN5OWFCbptROBUlqgGaYF1f7oF8jDCvrZiGIUQJZZEfCWI6QPVzV3L/o8at0PavPSzrjVhfUPdpJvg0cg==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-netbsd-arm64@7.1.2': {
        integrity: 'sha512-SIdelBM3Ez7gnKRKX7E+G3amRZxOfFOXNBG1+ctQ2o1WwXu1xv9vFUJZMNtEphmAA+X/kn1qMICra3Ere6xnBw==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-netbsd-x64@7.1.2': {
        integrity: 'sha512-2ARc0RcV2C4ZMk5IGY2F7CwxQG109haDqKhW/ipjcqwcpirBA6Hsco80Fd1BEmEsEZZxRCNRsOTYDmry4hmvjg==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-openbsd-arm64@7.1.2': {
        integrity: 'sha512-7jGJg4ONS55EDZ1XM9NjAh8KMzs12d8Z5D9fNmXZCENUV9w9DsbTi6+tuJkZz+duv/2qwG4DN/uAjl/Hjld/mw==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-openbsd-x64@7.1.2': {
        integrity: 'sha512-9eVxgWWbFYKitj1QdWooGuGtkRi9/G0voRkavzDSofnCeKk66fGTRnpl77JoeQvrQURQu2NdbE6W+1giO6Mpnw==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-sunos-x64@7.1.2': {
        integrity: 'sha512-o38jupUDH8Q+JE1i8CKZU4Qo54LTmpwXec0zajQ9L/hxSR/C/9NRYWa1oTM5KOBIAiPKThx5zCWNs0UNEfIeLg==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-win32-arm64@7.1.2': {
        integrity: 'sha512-rX04yghyJ/j+MHeTZ4tF+UEGxJd5ou3vN8/MhEP1HyiGwxDx+di6AWv7jfQppBW5L31d9eIraIgkI64SDwYiFA==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
    '@typescript/typescript-win32-x64@7.1.2': {
        integrity: 'sha512-SNVdGaIOq1Ju3DwgbFp6ZgO3mLjR2Glav8VZkTVcfl3yrVVnU5XXKHLHzSNuuQzh/eB72A/+ekqeJ3vr8ofvgQ==',
        license: ['Apache-2.0'],
        source: TYPESCRIPT_SOURCE,
    },
};

module.exports = { PLATFORM_OPTIONAL_METADATA, TYPESCRIPT_SOURCE };
