(() => {
  function distance(red, green, blue, reference) {
    return Math.max(Math.abs(red - reference[0]), Math.abs(green - reference[1]), Math.abs(blue - reference[2]));
  }

  function clearLightBorder(imageData) {
    const { width, height, data } = imageData;
    const count = width * height;
    const colorAt = index => data.subarray(index * 4, index * 4 + 4);
    const light = color => Math.min(...color.subarray(0, 3)) >= 188
      && (color[0] + color[1] + color[2]) / 3 >= 221;
    const similar = (color, reference, tolerance) => distance(color[0], color[1], color[2], reference) <= tolerance;

    const insetX = Math.min(3, Math.floor(width / 4));
    const insetY = Math.min(3, Math.floor(height / 4));
    const corners = [
      insetY * width + insetX,
      insetY * width + width - 1 - insetX,
      (height - 1 - insetY) * width + insetX,
      (height - 1 - insetY) * width + width - 1 - insetX
    ].map(colorAt).filter(color => color[3] === 255 && light(color));
    const background = corners.find(color => corners.filter(other => similar(other, color, 14)).length >= 3);
    if (!background) return false;

    const border = [];
    for (let x = 0; x < width; x++) border.push(x, (height - 1) * width + x);
    for (let y = 1; y < height - 1; y++) border.push(y * width, y * width + width - 1);
    let transparent = 0;
    let matches = 0;
    for (const index of border) {
      const color = colorAt(index);
      if (color[3] < 250) transparent++;
      if (color[3] === 255 && similar(color, background, 17)) matches++;
    }
    if (transparent / border.length > 0.02 || matches / border.length < 0.68) return false;

    const seen = new Uint8Array(count);
    const queue = new Uint32Array(count);
    let tail = 0;
    function enqueue(index) {
      if (seen[index]) return;
      const offset = index * 4;
      if (data[offset + 3] !== 255 || distance(data[offset], data[offset + 1], data[offset + 2], background) > 18) return;
      seen[index] = 1;
      queue[tail++] = index;
    }
    for (const index of border) enqueue(index);
    for (let head = 0; head < tail; head++) {
      const index = queue[head];
      const x = index % width;
      if (x > 0) enqueue(index - 1);
      if (x < width - 1) enqueue(index + 1);
      if (index >= width) enqueue(index - width);
      if (index < count - width) enqueue(index + width);
    }

    // If almost every pixel is light or only a narrow border matches, keep the original.
    if (tail < count * 0.02 || tail > count * 0.995) return false;
    for (let index = 0; index < tail; index++) data[queue[index] * 4 + 3] = 0;
    return true;
  }

  async function removeLightLogoBackground(source, name) {
    const image = new Image();
    image.src = source;
    await image.decode();

    const scale = Math.min(1, 1500 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(image.naturalWidth * scale);
    canvas.height = Math.round(image.naturalHeight * scale);
    if (canvas.width < 8 || canvas.height < 8) return null;

    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    if (!clearLightBorder(pixels)) return null;

    context.putImageData(pixels, 0, 0);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) return null;
    return new File([blob], name.replace(/\.[^.]+$/, '') + '-transparente.png', { type: 'image/png' });
  }

  window.removeLightLogoBackground = removeLightLogoBackground;
})();
